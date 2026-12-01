/**
 * An in-memory `LearnerModelQueryable` for the store tests.
 *
 * It understands exactly the statement shapes `lib/learner-model/store.ts`
 * emits and implements them over plain row arrays. That is enough to test the
 * store's contract without a database, and — importantly — it is honest about
 * isolation: rows are only filtered by the `owner_id` / `learner_key`
 * predicates actually present in the SQL. Delete one of those predicates from
 * the store and a foreign scope's rows come back, which is what makes the
 * isolation tests able to fail (see `store.test.ts`).
 *
 * Unsupported SQL throws, so a new statement shape cannot silently pass.
 */
type Row = Record<string, unknown>;

const TABLES = ['learner_profiles', 'learner_concepts', 'learner_events'] as const;
type Table = (typeof TABLES)[number];

const CONFLICT_KEYS: Record<Table, string[]> = {
  learner_profiles: ['owner_id', 'learner_key'],
  learner_concepts: ['owner_id', 'learner_key', 'concept_id'],
  learner_events: ['id'],
};

/** Upsert columns that keep their stored value when the new value is null. */
const KEEP_ON_NULL = new Set([
  'stage',
  'subject',
  'goals',
  'preferences',
  'confidence',
  'evidence',
]);

function normalizeSql(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function splitList(text: string): string[] {
  return splitTopLevel(text);
}

/** Split on commas at paren depth 0, ignoring commas inside single quotes. */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = false;
  let current = '';
  for (const char of text) {
    if (quote) {
      current += char;
      if (char === "'") quote = false;
      continue;
    }
    if (char === "'") {
      quote = true;
      current += char;
      continue;
    }
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  if (current.trim() !== '') parts.push(current.trim());
  return parts.filter((part) => part !== '');
}

/** `$n` or `COALESCE($n, <literal>)` → the bound value and whether it was provided. */
function resolveExpression(
  expression: string,
  params: unknown[],
): { value: unknown; provided: unknown } {
  const direct = /^\$(\d+)$/.exec(expression);
  if (direct) {
    const value = params[Number(direct[1]) - 1];
    return { value, provided: value };
  }
  const coalesce = /^COALESCE\(\s*\$(\d+)\s*,\s*(.+)\)$/i.exec(expression);
  if (coalesce) {
    const provided = params[Number(coalesce[1]) - 1];
    if (provided !== null && provided !== undefined) return { value: provided, provided };
    return { value: parseLiteral(coalesce[2].trim()), provided: null };
  }
  throw new Error(`FakeLearnerDatabase: unsupported value expression ${expression}`);
}

function parseLiteral(literal: string): unknown {
  if (/^'.*'$/.test(literal)) return literal.slice(1, -1);
  if (/^-?\d+(\.\d+)?$/.test(literal)) return Number(literal);
  if (/^(true|false)$/i.test(literal)) return literal.toLowerCase() === 'true';
  if (/^NULL$/i.test(literal)) return null;
  throw new Error(`FakeLearnerDatabase: unsupported literal ${literal}`);
}

export class FakeLearnerDatabase {
  readonly profiles: Row[] = [];
  readonly concepts: Row[] = [];
  readonly events: Row[] = [];
  /** Every SQL statement the store issued, normalized. */
  readonly statements: string[] = [];
  private nextEventId = 1;

  private table(name: string): Row[] {
    if (name === 'learner_profiles') return this.profiles;
    if (name === 'learner_concepts') return this.concepts;
    if (name === 'learner_events') return this.events;
    throw new Error(`FakeLearnerDatabase: unknown table ${name}`);
  }

  private static tableName(name: string): Table {
    if ((TABLES as readonly string[]).includes(name)) return name as Table;
    throw new Error(`FakeLearnerDatabase: unknown table ${name}`);
  }

  async query<TRow extends Row = Row>(
    text: string,
    params: unknown[] = [],
  ): Promise<{ rows: TRow[] }> {
    const sql = normalizeSql(text);
    this.statements.push(sql);
    return { rows: this.execute(sql, params) as TRow[] };
  }

  private execute(sql: string, params: unknown[]): Row[] {
    if (/^(CREATE TABLE|CREATE INDEX|BEGIN|COMMIT|ROLLBACK)/i.test(sql)) return [];
    if (/^INSERT INTO/i.test(sql)) return this.insert(sql, params);
    if (/^SELECT/i.test(sql)) return this.select(sql, params);
    throw new Error(`FakeLearnerDatabase: unsupported statement: ${sql}`);
  }

  private insert(sql: string, params: unknown[]): Row[] {
    const head = /INSERT INTO (\w+) \(([\s\S]*?)\) VALUES \(/i.exec(sql);
    if (!head) throw new Error(`FakeLearnerDatabase: unsupported INSERT: ${sql}`);
    const valuesStart = head.index + head[0].length;
    let depth = 1;
    let end = valuesStart;
    for (; end < sql.length; end += 1) {
      if (sql[end] === '(') depth += 1;
      if (sql[end] === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    if (depth !== 0) throw new Error(`FakeLearnerDatabase: unbalanced INSERT: ${sql}`);
    const table = FakeLearnerDatabase.tableName(head[1]);
    const columns = splitList(head[2]);
    const placeholders = splitList(sql.slice(valuesStart, end));
    if (columns.length !== placeholders.length) {
      throw new Error(`FakeLearnerDatabase: column/placeholder mismatch: ${sql}`);
    }
    const incoming: Row = {};
    const provided: Row = {};
    columns.forEach((column, index) => {
      const resolved = resolveExpression(placeholders[index], params);
      incoming[column] = resolved.value;
      provided[column] = resolved.provided;
    });

    const rows = this.table(table);
    const keyColumns = CONFLICT_KEYS[table];
    const existing =
      table === 'learner_events'
        ? undefined
        : rows.find((row) => keyColumns.every((key) => row[key] === incoming[key]));

    let stored: Row;
    if (!existing) {
      stored = { ...incoming };
      if (table === 'learner_events') stored.id = this.nextEventId++;
      rows.push(stored);
    } else {
      for (const [column, value] of Object.entries(incoming)) {
        if (column === 'created_at' && existing.created_at !== undefined) continue;
        if (
          provided[column] === null &&
          KEEP_ON_NULL.has(column) &&
          existing[column] !== undefined
        ) {
          continue;
        }
        existing[column] = value;
      }
      stored = existing;
    }

    const returning = /RETURNING ([\s\S]*)$/i.exec(sql);
    if (!returning) return [];
    const returnColumns = splitList(returning[1]);
    return [this.projectRow(stored, returnColumns)];
  }

  private select(sql: string, params: unknown[]): Row[] {
    const match = /^SELECT ([\s\S]*?) FROM (\w+)([\s\S]*)$/i.exec(sql);
    if (!match) throw new Error(`FakeLearnerDatabase: unsupported SELECT: ${sql}`);
    const table = FakeLearnerDatabase.tableName(match[2]);
    const rest = match[3] ?? '';
    let rows = [...this.table(table)];

    const equals = (column: string): number | undefined => {
      const found = new RegExp(`\\b${column} = \\$(\\d+)`).exec(rest);
      return found ? Number(found[1]) - 1 : undefined;
    };
    const ownerIndex = equals('owner_id');
    if (ownerIndex !== undefined) rows = rows.filter((row) => row.owner_id === params[ownerIndex]);
    const learnerIndex = equals('learner_key');
    if (learnerIndex !== undefined) {
      rows = rows.filter((row) => row.learner_key === params[learnerIndex]);
    }
    const conceptIndex = equals('concept_id');
    if (conceptIndex !== undefined) {
      rows = rows.filter((row) => row.concept_id === params[conceptIndex]);
    }

    const afterId = /\bid > \$(\d+)/.exec(rest);
    if (afterId) {
      const bound = params[Number(afterId[1]) - 1] as number;
      rows = rows.filter((row) => Number(row.id) > bound);
    }

    const kindIn = /\bkind IN \(([^)]*)\)/i.exec(rest);
    if (kindIn) {
      const allowed = splitList(kindIn[1]).map((placeholder) => {
        const index = /^\$(\d+)$/.exec(placeholder);
        if (!index) throw new Error(`FakeLearnerDatabase: bad IN placeholder ${placeholder}`);
        return params[Number(index[1]) - 1];
      });
      rows = rows.filter((row) => allowed.includes(row.kind));
    }

    const conceptIn = /\bconcept_id IN \(([^)]*)\)/i.exec(rest);
    if (conceptIn) {
      const allowed = splitList(conceptIn[1]).map((placeholder) => {
        const index = /^\$(\d+)$/.exec(placeholder);
        if (!index) throw new Error(`FakeLearnerDatabase: bad IN placeholder ${placeholder}`);
        return params[Number(index[1]) - 1];
      });
      rows = rows.filter((row) => allowed.includes(row.concept_id));
    }

    if (/ORDER BY score ASC/i.test(rest)) {
      rows.sort(
        (a, b) =>
          Number(a.score) - Number(b.score) ||
          String(a.concept_id).localeCompare(String(b.concept_id)),
      );
    }
    if (/ORDER BY id ASC/i.test(rest)) {
      rows.sort((a, b) => Number(a.id) - Number(b.id));
    }

    const limit = /\bLIMIT \$(\d+)/i.exec(rest);
    if (limit) {
      const count = params[Number(limit[1]) - 1] as number;
      rows = rows.slice(0, count);
    }

    const columns = splitList(match[1]);
    return rows.map((row) => this.projectRow(row, columns));
  }

  private projectRow(row: Row, columns: string[]): Row {
    const projected: Row = {};
    for (const column of columns) projected[column] = row[column];
    return projected;
  }
}

/**
 * Assert that the store's own statements never lean on a PostgreSQL feature
 * the contract excludes: array-typed parameters and `jsonb` columns. TIMESTAMPTZ
 * is allowed nowhere either — timestamps are epoch-millisecond doubles.
 */
export function assertPortableSql(statements: readonly string[]): void {
  for (const sql of statements) {
    if (/\bjsonb\b/i.test(sql)) throw new Error(`non-portable jsonb column: ${sql}`);
    if (/\bTEXT\[\]|\bINTEGER\[\]|::\w+\[\]/i.test(sql)) {
      throw new Error(`non-portable array type: ${sql}`);
    }
  }
}
