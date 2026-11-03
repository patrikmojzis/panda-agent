import {DREAMING_SKILL_CONTENT, DREAMING_SKILL_DESCRIPTION} from "../../prompts/skills/dreaming.js";
import {requireBoolean} from "../../lib/booleans.js";
import {readOptionalJsonValue, stringifyOptionalJsonValue} from "../../lib/json.js";
import {requireNonNegativeInteger} from "../../lib/numbers.js";
import type {PgPoolLike} from "../../lib/postgres-query.js";
import {requireNonEmptyString} from "../../lib/strings.js";
import {optionalTimestampMillis, requireTimestampMillis} from "../../lib/postgres-values.js";
import {buildAgentTableNames, type AgentTableNames} from "./postgres-shared.js";
import type {AgentStore} from "./store.js";
import type {
  AgentPairingRecord,
  AgentRecord,
  AgentSkillRecord,
  BootstrapAgentInput,
  SetAgentSkillOptions,
} from "./types.js";
import {
  AgentSkillNotEditableError,
  normalizeAgentLiveVoice,
  normalizeAgentKey,
  normalizeAgentSkillContent,
  normalizeAgentSkillDescription,
  normalizeAgentSkillTags,
  normalizePersistedAgentSkillDescription,
  normalizeSkillKey,
} from "./types.js";

export interface PostgresAgentStoreOptions {
  pool: PgPoolLike;
}

function parseAgentStatus(value: unknown): AgentRecord["status"] {
  if (value === "active" || value === "deleted") {
    return value;
  }

  throw new Error(`Unsupported agent status ${String(value)}.`);
}

function parseAgentRow(row: Record<string, unknown>): AgentRecord {
  return {
    agentKey: normalizeAgentKey(
      requireNonEmptyString(row.agent_key, "Agent row is missing agent key."),
    ),
    displayName: requireNonEmptyString(row.display_name, "Agent row is missing display name."),
    status: parseAgentStatus(row.status),
    metadata: readOptionalJsonValue(row.metadata, "Agent metadata"),
    liveVoice: normalizeAgentLiveVoice(
      requireNonEmptyString(row.live_voice, "Agent row is missing live voice."),
    ),
    createdAt: requireTimestampMillis(row.created_at, "Agent created_at must be a valid timestamp."),
    updatedAt: requireTimestampMillis(row.updated_at, "Agent updated_at must be a valid timestamp."),
  };
}

function parseAgentSkillTags(value: unknown): string[] {
  if (value === null || value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error("Agent skill tags must be an array of strings.");
  }
  return normalizeAgentSkillTags(value);
}

function parseAgentSkillEditable(value: unknown): boolean {
  if (value === null || value === undefined) {
    return true;
  }

  return requireBoolean(value, "Agent skill agent_editable must be a boolean.");
}

function parseAgentSkillRow(row: Record<string, unknown>): AgentSkillRecord {
  return {
    agentKey: normalizeAgentKey(
      requireNonEmptyString(row.agent_key, "Agent skill row is missing agent key."),
    ),
    skillKey: normalizeSkillKey(
      requireNonEmptyString(row.skill_key, "Agent skill row is missing skill key."),
    ),
    description: normalizePersistedAgentSkillDescription(
      requireNonEmptyString(row.description, "Agent skill row is missing description."),
    ),
    content: normalizeAgentSkillContent(
      requireNonEmptyString(row.content, "Agent skill row is missing content."),
    ),
    tags: parseAgentSkillTags(row.tags),
    agentEditable: parseAgentSkillEditable(row.agent_editable),
    lastLoadedAt: optionalTimestampMillis(row.last_loaded_at, "Agent skill last_loaded_at must be a valid timestamp."),
    loadCount: requireNonNegativeInteger(row.load_count ?? 0, "Agent skill load count"),
    createdAt: requireTimestampMillis(row.created_at, "Agent skill created_at must be a valid timestamp."),
    updatedAt: requireTimestampMillis(row.updated_at, "Agent skill updated_at must be a valid timestamp."),
  };
}

function parseAgentPairingRow(row: Record<string, unknown>): AgentPairingRecord {
  return {
    agentKey: normalizeAgentKey(
      requireNonEmptyString(row.agent_key, "Agent pairing row is missing agent key."),
    ),
    identityId: requireIdentityId(
      requireNonEmptyString(row.identity_id, "Agent pairing row is missing identity id."),
    ),
    metadata: readOptionalJsonValue(row.metadata, "Agent pairing metadata"),
    createdAt: requireTimestampMillis(row.created_at, "Agent pairing created_at must be a valid timestamp."),
    updatedAt: requireTimestampMillis(row.updated_at, "Agent pairing updated_at must be a valid timestamp."),
  };
}

function requireIdentityId(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error("Identity id must not be empty.");
  }

  return trimmed;
}

function missingAgentError(agentKey: string): Error {
  return new Error(`Unknown agent ${agentKey}. Create it with \`panda agent create ${agentKey}\`.`);
}

export class PostgresAgentStore implements AgentStore {
  private readonly pool: PgPoolLike;
  private readonly tables: AgentTableNames;

  constructor(options: PostgresAgentStoreOptions) {
    this.pool = options.pool;
    this.tables = buildAgentTableNames();
  }

  async bootstrapAgent(input: BootstrapAgentInput): Promise<AgentRecord> {
    const agentKey = normalizeAgentKey(input.agentKey);
    const liveVoice = input.liveVoice === undefined
      ? undefined
      : normalizeAgentLiveVoice(input.liveVoice);
    const client = await this.pool.connect();

    try {
      await client.query("BEGIN");
      const created = liveVoice === undefined
        ? await client.query(`
        INSERT INTO ${this.tables.agents} (
          agent_key,
          display_name,
          status,
          metadata
        ) VALUES (
          $1,
          $2,
          $3,
          $4::jsonb
        )
        RETURNING *
      `, [
        agentKey,
        input.displayName.trim() || agentKey,
        parseAgentStatus(input.status ?? "active"),
        stringifyOptionalJsonValue(input.metadata, "Agent metadata"),
      ])
        : await client.query(`
        INSERT INTO ${this.tables.agents} (
          agent_key,
          display_name,
          status,
          metadata,
          live_voice
        ) VALUES (
          $1,
          $2,
          $3,
          $4::jsonb,
          $5
        )
        RETURNING *
      `, [
        agentKey,
        input.displayName.trim() || agentKey,
        parseAgentStatus(input.status ?? "active"),
        stringifyOptionalJsonValue(input.metadata, "Agent metadata"),
        liveVoice,
      ]);

      await client.query(`
        INSERT INTO ${this.tables.agentSkills} (agent_key, skill_key, description, content, tags)
        VALUES ($1, 'dreaming', $2, $3, ARRAY['memory']::text[])
        ON CONFLICT (agent_key, skill_key) DO NOTHING
      `, [agentKey, DREAMING_SKILL_DESCRIPTION, DREAMING_SKILL_CONTENT]);
      await client.query("COMMIT");
      return parseAgentRow(created.rows[0] as Record<string, unknown>);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  /** Install missing defaults without replacing an agent's stored customization. */
  async seedBuiltinSkills(): Promise<void> {
    await this.pool.query(`
      INSERT INTO ${this.tables.agentSkills} (agent_key, skill_key, description, content, tags)
      SELECT agent_key, 'dreaming', $1, $2, ARRAY['memory']::text[]
      FROM ${this.tables.agents}
      WHERE status = 'active'
      ON CONFLICT (agent_key, skill_key) DO NOTHING
    `, [DREAMING_SKILL_DESCRIPTION, DREAMING_SKILL_CONTENT]);
  }

  async getAgent(agentKey: string): Promise<AgentRecord> {
    const normalizedKey = normalizeAgentKey(agentKey);
    const result = await this.pool.query(
      `SELECT * FROM ${this.tables.agents} WHERE agent_key = $1`,
      [normalizedKey],
    );
    const row = result.rows[0];
    if (!row) {
      throw missingAgentError(normalizedKey);
    }

    return parseAgentRow(row as Record<string, unknown>);
  }

  async listAgents(): Promise<readonly AgentRecord[]> {
    const result = await this.pool.query(`
      SELECT *
      FROM ${this.tables.agents}
      ORDER BY agent_key ASC
    `);

    return result.rows.map((row) => parseAgentRow(row as Record<string, unknown>));
  }

  async setLiveVoice(agentKey: string, voice: string): Promise<AgentRecord> {
    const normalizedKey = normalizeAgentKey(agentKey);
    const result = await this.pool.query(`
      UPDATE ${this.tables.agents}
      SET live_voice = $2, updated_at = NOW()
      WHERE agent_key = $1
      RETURNING *
    `, [normalizedKey, normalizeAgentLiveVoice(voice)]);
    const row = result.rows[0];
    if (!row) throw missingAgentError(normalizedKey);
    return parseAgentRow(row as Record<string, unknown>);
  }

  async ensurePairing(agentKey: string, identityId: string): Promise<AgentPairingRecord> {
    const result = await this.pool.query(`
      INSERT INTO ${this.tables.agentPairings} (
        agent_key,
        identity_id
      ) VALUES (
        $1,
        $2
      )
      ON CONFLICT (agent_key, identity_id)
      DO UPDATE SET updated_at = NOW()
      RETURNING *
    `, [
      normalizeAgentKey(agentKey),
      requireIdentityId(identityId),
    ]);

    return parseAgentPairingRow(result.rows[0] as Record<string, unknown>);
  }

  async deletePairing(agentKey: string, identityId: string): Promise<boolean> {
    const result = await this.pool.query(`
      DELETE FROM ${this.tables.agentPairings}
      WHERE agent_key = $1
        AND identity_id = $2
    `, [
      normalizeAgentKey(agentKey),
      requireIdentityId(identityId),
    ]);

    return (result.rowCount ?? 0) > 0;
  }

  async listAgentPairings(agentKey: string): Promise<readonly AgentPairingRecord[]> {
    const result = await this.pool.query(`
      SELECT *
      FROM ${this.tables.agentPairings}
      WHERE agent_key = $1
      ORDER BY created_at ASC
    `, [normalizeAgentKey(agentKey)]);

    return result.rows.map((row) => parseAgentPairingRow(row as Record<string, unknown>));
  }

  async listIdentityPairings(identityId: string): Promise<readonly AgentPairingRecord[]> {
    const result = await this.pool.query(`
      SELECT *
      FROM ${this.tables.agentPairings}
      WHERE identity_id = $1
      ORDER BY created_at ASC
    `, [requireIdentityId(identityId)]);

    return result.rows.map((row) => parseAgentPairingRow(row as Record<string, unknown>));
  }

  async listAgentSkills(agentKey: string): Promise<readonly AgentSkillRecord[]> {
    const result = await this.pool.query(`
      SELECT *
      FROM ${this.tables.agentSkills}
      WHERE agent_key = $1
      ORDER BY skill_key ASC
    `, [
      normalizeAgentKey(agentKey),
    ]);

    return result.rows.map((row) => parseAgentSkillRow(row as Record<string, unknown>));
  }

  async readAgentSkill(agentKey: string, skillKey: string): Promise<AgentSkillRecord | null> {
    const result = await this.pool.query(`
      SELECT *
      FROM ${this.tables.agentSkills}
      WHERE agent_key = $1
        AND skill_key = $2
    `, [
      normalizeAgentKey(agentKey),
      normalizeSkillKey(skillKey),
    ]);

    const row = result.rows[0];
    return row ? parseAgentSkillRow(row as Record<string, unknown>) : null;
  }

  async loadAgentSkill(agentKey: string, skillKey: string): Promise<AgentSkillRecord | null> {
    const result = await this.pool.query(`
      UPDATE ${this.tables.agentSkills}
      SET
        last_loaded_at = NOW(),
        load_count = load_count + 1
      WHERE agent_key = $1
        AND skill_key = $2
      RETURNING *
    `, [
      normalizeAgentKey(agentKey),
      normalizeSkillKey(skillKey),
    ]);

    const row = result.rows[0];
    return row ? parseAgentSkillRow(row as Record<string, unknown>) : null;
  }

  async setAgentSkill(
    agentKey: string,
    skillKey: string,
    description: string,
    content: string,
    tags: readonly unknown[] = [],
    options: SetAgentSkillOptions = {},
  ): Promise<AgentSkillRecord> {
    const normalizedTags = normalizeAgentSkillTags(tags);
    const result = await this.pool.query(`
      INSERT INTO ${this.tables.agentSkills} AS skill (
        agent_key,
        skill_key,
        description,
        content,
        tags,
        agent_editable
      ) VALUES (
        $1,
        $2,
        $3,
        $4,
        $5::text[],
        COALESCE($6::boolean, TRUE)
      )
      ON CONFLICT (agent_key, skill_key)
      DO UPDATE SET
        description = EXCLUDED.description,
        content = EXCLUDED.content,
        tags = EXCLUDED.tags,
        agent_editable = CASE
          WHEN $6::boolean IS NULL THEN skill.agent_editable
          ELSE EXCLUDED.agent_editable
        END,
        updated_at = NOW()
      RETURNING *
    `, [
      normalizeAgentKey(agentKey),
      normalizeSkillKey(skillKey),
      normalizeAgentSkillDescription(description),
      normalizeAgentSkillContent(content),
      normalizedTags,
      options.agentEditable ?? null,
    ]);

    return parseAgentSkillRow(result.rows[0] as Record<string, unknown>);
  }

  async setAgentSkillAsAgent(agentKey: string, skillKey: string, description: string, content: string, tags: readonly unknown[] = []): Promise<AgentSkillRecord> {
    const normalizedAgentKey = normalizeAgentKey(agentKey);
    const normalizedSkillKey = normalizeSkillKey(skillKey);
    const normalizedDescription = normalizeAgentSkillDescription(description);
    const normalizedContent = normalizeAgentSkillContent(content);
    const normalizedTags = normalizeAgentSkillTags(tags);

    const update = async (): Promise<AgentSkillRecord | null> => {
      const result = await this.pool.query(`
        UPDATE ${this.tables.agentSkills}
        SET
          description = $3,
          content = $4,
          tags = $5::text[],
          updated_at = NOW()
        WHERE agent_key = $1
          AND skill_key = $2
          AND agent_editable = TRUE
        RETURNING *
      `, [
        normalizedAgentKey,
        normalizedSkillKey,
        normalizedDescription,
        normalizedContent,
        normalizedTags,
      ]);

      const row = result.rows[0];
      return row ? parseAgentSkillRow(row as Record<string, unknown>) : null;
    };

    const updated = await update();
    if (updated) {
      return updated;
    }

    const existing = await this.readAgentSkill(normalizedAgentKey, normalizedSkillKey);
    if (existing && !existing.agentEditable) {
      throw new AgentSkillNotEditableError();
    }

    const inserted = await this.pool.query(`
      INSERT INTO ${this.tables.agentSkills} (
        agent_key,
        skill_key,
        description,
        content,
        tags,
        agent_editable
      ) VALUES (
        $1,
        $2,
        $3,
        $4,
        $5::text[],
        TRUE
      )
      ON CONFLICT (agent_key, skill_key) DO NOTHING
      RETURNING *
    `, [
      normalizedAgentKey,
      normalizedSkillKey,
      normalizedDescription,
      normalizedContent,
      normalizedTags,
    ]);
    const insertedRow = inserted.rows[0];
    if (insertedRow) {
      return parseAgentSkillRow(insertedRow as Record<string, unknown>);
    }

    const conflicted = await this.readAgentSkill(normalizedAgentKey, normalizedSkillKey);
    if (conflicted && !conflicted.agentEditable) {
      throw new AgentSkillNotEditableError();
    }

    const retried = await update();
    if (retried) {
      return retried;
    }

    throw new Error("Agent skill update did not return a row.");
  }

  async updateAgentSkillDescriptionAsAgent(
    agentKey: string,
    skillKey: string,
    description: string,
  ): Promise<AgentSkillRecord | null> {
    const normalizedAgentKey = normalizeAgentKey(agentKey);
    const normalizedSkillKey = normalizeSkillKey(skillKey);
    const normalizedDescription = normalizeAgentSkillDescription(description);

    const result = await this.pool.query(`
      UPDATE ${this.tables.agentSkills}
      SET
        description = $3,
        updated_at = NOW()
      WHERE agent_key = $1
        AND skill_key = $2
        AND agent_editable = TRUE
      RETURNING *
    `, [
      normalizedAgentKey,
      normalizedSkillKey,
      normalizedDescription,
    ]);

    const row = result.rows[0];
    if (row) {
      return parseAgentSkillRow(row as Record<string, unknown>);
    }

    const existing = await this.readAgentSkill(normalizedAgentKey, normalizedSkillKey);
    if (existing && !existing.agentEditable) {
      throw new AgentSkillNotEditableError();
    }

    return null;
  }

  async deleteAgentSkill(agentKey: string, skillKey: string): Promise<boolean> {
    const result = await this.pool.query(`
      DELETE FROM ${this.tables.agentSkills}
      WHERE agent_key = $1
        AND skill_key = $2
    `, [
      normalizeAgentKey(agentKey),
      normalizeSkillKey(skillKey),
    ]);

    return (result.rowCount ?? 0) > 0;
  }

  async deleteAgentSkillAsAgent(agentKey: string, skillKey: string): Promise<boolean> {
    const normalizedAgentKey = normalizeAgentKey(agentKey);
    const normalizedSkillKey = normalizeSkillKey(skillKey);
    const result = await this.pool.query(`
      DELETE FROM ${this.tables.agentSkills}
      WHERE agent_key = $1
        AND skill_key = $2
        AND agent_editable = TRUE
    `, [
      normalizedAgentKey,
      normalizedSkillKey,
    ]);

    if ((result.rowCount ?? 0) > 0) {
      return true;
    }

    const existing = await this.readAgentSkill(normalizedAgentKey, normalizedSkillKey);
    if (existing && !existing.agentEditable) {
      throw new AgentSkillNotEditableError();
    }

    return false;
  }
}
