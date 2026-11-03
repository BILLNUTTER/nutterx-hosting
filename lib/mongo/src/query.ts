import mongoose, { type Model } from "mongoose";
import {
  App as AppModel,
  Log as LogModel,
  PasswordResetRequest as PasswordResetRequestModel,
  Payment as PaymentModel,
  PesapalSettings as PesapalSettingsModel,
  Subscription as SubscriptionModel,
  User as UserModel,
} from "./models/index.js";

type ColumnRef = { readonly __column: true; readonly field: string };
type Comparison = "eq" | "gt" | "gte" | "lt" | "lte";

type Predicate =
  | { kind: "comparison"; column: ColumnRef; operator: Comparison; value: unknown }
  | { kind: "in"; column: ColumnRef; values: unknown[] }
  | { kind: "logical"; operator: "and" | "or"; conditions: Predicate[] };

type SortTerm = { column: ColumnRef; direction: 1 | -1 };
type AggregateExpression = {
  readonly __aggregate: true;
  readonly kind: "count" | "sum";
  readonly field?: string;
  readonly asString: boolean;
};
type Selection = Record<string, ColumnRef | AggregateExpression>;
type MongoTable = Record<string, ColumnRef>;

const tableModels = new WeakMap<object, Model<any>>();

function defineTable(model: Model<any>): MongoTable {
  const table = new Proxy(Object.create(null) as MongoTable, {
    get(_target, property) {
      if (typeof property !== "string") return undefined;
      return { __column: true, field: property } satisfies ColumnRef;
    },
  });
  tableModels.set(table, model);
  return table;
}

function isColumn(value: unknown): value is ColumnRef {
  return Boolean(value && typeof value === "object" && "__column" in value);
}

function isAggregate(value: unknown): value is AggregateExpression {
  return Boolean(value && typeof value === "object" && "__aggregate" in value);
}

function modelFor(table: MongoTable): Model<any> {
  const model = tableModels.get(table);
  if (!model) throw new Error("A MongoDB model is required for this query");
  return model;
}

function mongoField(field: string): string {
  return field === "id" ? "_id" : field;
}

function normalizeId(value: unknown): unknown {
  if (value instanceof mongoose.Types.ObjectId) return value;
  if (typeof value !== "string") return value;
  if (!mongoose.isValidObjectId(value)) return undefined;
  return new mongoose.Types.ObjectId(value);
}

function compilePredicate(predicate: Predicate | undefined): Record<string, any> {
  if (!predicate) return {};

  if (predicate.kind === "logical") {
    const conditions = predicate.conditions.map(compilePredicate);
    if (!conditions.length) return {};
    return { [predicate.operator === "and" ? "$and" : "$or"]: conditions };
  }

  const field = mongoField(predicate.column.field);
  if (predicate.kind === "in") {
    const values =
      field === "_id"
        ? predicate.values.map(normalizeId).filter((value) => value !== undefined)
        : predicate.values;
    return { [field]: { $in: values } };
  }

  const value = field === "_id" ? normalizeId(predicate.value) : predicate.value;
  if (field === "_id" && value === undefined) return { _id: { $exists: false } };
  if (predicate.operator === "eq") return { [field]: value };
  const operator = {
    gt: "$gt",
    gte: "$gte",
    lt: "$lt",
    lte: "$lte",
  }[predicate.operator];
  return { [field]: { [operator]: value } };
}

function serializeDocument<T extends Record<string, any>>(document: T): Record<string, any> {
  const { _id, __v, ...fields } = document;
  return {
    ...fields,
    ...( _id === undefined ? {} : { id: String(_id) }),
  };
}

function aggregateValue(value: unknown, expression: AggregateExpression): unknown {
  const result = value ?? (expression.kind === "count" || expression.kind === "sum" ? 0 : null);
  return expression.asString ? String(result) : result;
}

class SelectBuilder implements PromiseLike<any[]> {
  private table?: MongoTable;
  private predicate?: Predicate;
  private sortTerms: SortTerm[] = [];
  private groupColumns: ColumnRef[] = [];
  private maxRows?: number;

  constructor(private readonly selection?: Selection) {}

  from(table: MongoTable): this {
    this.table = table;
    return this;
  }

  where(predicate: Predicate): this {
    this.predicate = predicate;
    return this;
  }

  orderBy(...terms: Array<SortTerm | ColumnRef>): this {
    this.sortTerms = terms.map((term) =>
      isColumn(term) ? { column: term, direction: 1 } : term
    );
    return this;
  }

  groupBy(...columns: ColumnRef[]): this {
    this.groupColumns = columns;
    return this;
  }

  limit(rows: number): this {
    this.maxRows = rows;
    return this;
  }

  then<TResult1 = any[], TResult2 = never>(
    onfulfilled?: ((value: any[]) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return this.execute().then(onfulfilled ?? undefined, onrejected ?? undefined);
  }

  private async execute(): Promise<any[]> {
    if (!this.table) throw new Error("MongoDB query is missing a model");
    const model = modelFor(this.table);
    const filter = compilePredicate(this.predicate);
    const entries = Object.entries(this.selection ?? {});
    const aggregates = entries.filter(([, value]) => isAggregate(value));

    if (aggregates.length) {
      return this.groupColumns.length
        ? this.executeGroupedAggregate(model, filter, entries, aggregates)
        : this.executeAggregate(model, filter, entries, aggregates);
    }

    let query = model.find(filter);
    if (this.selection) {
      const projection: Record<string, 1> = {};
      for (const [, value] of entries) {
        if (isColumn(value)) projection[mongoField(value.field)] = 1;
      }
      query = query.select(projection);
    }
    if (this.sortTerms.length) {
      const sort = Object.fromEntries(
        this.sortTerms.map(({ column, direction }) => [mongoField(column.field), direction])
      );
      query = query.sort(sort);
    }
    if (this.maxRows !== undefined) query = query.limit(this.maxRows);

    const documents = await query.lean().exec();
    return documents.map((document: Record<string, any>) => {
      const row = serializeDocument(document);
      if (!this.selection) return row;

      return Object.fromEntries(
        entries
          .filter(([, value]) => isColumn(value))
          .map(([alias, value]) => {
            const column = value as ColumnRef;
            return [alias, row[column.field]];
          })
      );
    });
  }

  private async executeAggregate(
    model: Model<any>,
    filter: Record<string, any>,
    entries: Array<[string, ColumnRef | AggregateExpression]>,
    aggregates: Array<[string, ColumnRef | AggregateExpression]>
  ): Promise<any[]> {
    const result: Record<string, unknown> = {};
    for (const [alias, value] of aggregates) {
      const expression = value as AggregateExpression;
      if (expression.kind === "count") {
        const count = await model.countDocuments(filter).exec();
        result[alias] = aggregateValue(count, expression);
      } else if (expression.field) {
        const [sum] = await model
          .aggregate([
            { $match: filter },
            { $group: { _id: null, value: { $sum: `$${expression.field}` } } },
          ])
          .exec();
        result[alias] = aggregateValue(sum?.value, expression);
      } else {
        throw new Error("MongoDB sum aggregate is missing its field");
      }
    }
    if (entries.some(([, value]) => isColumn(value))) {
      throw new Error("MongoDB aggregate selections require groupBy for regular fields");
    }
    return [result];
  }

  private async executeGroupedAggregate(
    model: Model<any>,
    filter: Record<string, any>,
    entries: Array<[string, ColumnRef | AggregateExpression]>,
    aggregates: Array<[string, ColumnRef | AggregateExpression]>
  ): Promise<any[]> {
    if (this.groupColumns.length !== 1) {
      throw new Error("MongoDB adapter supports grouping by one field");
    }
    const groupColumn = this.groupColumns[0];
    const groupPath = mongoField(groupColumn.field);
    const groupAlias =
      entries.find(([, value]) => isColumn(value) && value.field === groupColumn.field)?.[0] ??
      groupColumn.field;
    const group: Record<string, any> = { _id: `$${groupPath}` };

    for (const [alias, value] of aggregates) {
      const expression = value as AggregateExpression;
      if (expression.kind === "count") group[alias] = { $sum: 1 };
      else if (expression.field) group[alias] = { $sum: `$${expression.field}` };
      else throw new Error("MongoDB sum aggregate is missing its field");
    }

    const rows = await model.aggregate([{ $match: filter }, { $group: group }]).exec();
    return rows.map((row: Record<string, any>) => {
      const result: Record<string, unknown> = {
        [groupAlias]: groupPath === "_id" ? String(row._id) : row._id,
      };
      for (const [alias, value] of aggregates) {
        const expression = value as AggregateExpression;
        result[alias] = aggregateValue(row[alias], expression);
      }
      return result;
    });
  }
}

class InsertBuilder implements PromiseLike<any> {
  private valuesToInsert: any;

  constructor(private readonly table: MongoTable) {}

  values(values: any): this {
    this.valuesToInsert = values;
    return this;
  }

  returning(): Promise<any[]> {
    return this.execute().then((documents) => documents);
  }

  then<TResult1 = any, TResult2 = never>(
    onfulfilled?: ((value: any) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return this.execute().then(onfulfilled ?? undefined, onrejected ?? undefined);
  }

  private async execute(): Promise<any> {
    if (this.valuesToInsert === undefined) throw new Error("MongoDB insert is missing values");
    const result = await modelFor(this.table).create(this.valuesToInsert);
    const documents = (Array.isArray(result) ? result : [result]).map((document) =>
      serializeDocument(document.toObject())
    );
    return documents;
  }
}

class UpdateBuilder implements PromiseLike<any> {
  private updateValues?: Record<string, unknown>;
  private predicate?: Predicate;

  constructor(private readonly table: MongoTable) {}

  set(values: Record<string, unknown>): this {
    this.updateValues = values;
    return this;
  }

  where(predicate: Predicate): this {
    this.predicate = predicate;
    return this;
  }

  returning(): Promise<any[]> {
    if (!this.updateValues) throw new Error("MongoDB update is missing values");
    return modelFor(this.table)
      .findOneAndUpdate(
        compilePredicate(this.predicate),
        { $set: this.updateValues },
        { new: true, runValidators: true }
      )
      .lean()
      .exec()
      .then((document) => (document ? [serializeDocument(document as Record<string, any>)] : []));
  }

  catch<TResult = never>(
    onrejected?: ((reason: any) => TResult | PromiseLike<TResult>) | null
  ): Promise<any | TResult> {
    return this.execute().catch(onrejected ?? undefined);
  }

  then<TResult1 = any, TResult2 = never>(
    onfulfilled?: ((value: any) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return this.execute().then(onfulfilled ?? undefined, onrejected ?? undefined);
  }

  private execute() {
    if (!this.updateValues) throw new Error("MongoDB update is missing values");
    return modelFor(this.table)
      .updateMany(
        compilePredicate(this.predicate),
        { $set: this.updateValues },
        { runValidators: true }
      )
      .exec();
  }
}

class DeleteBuilder implements PromiseLike<any> {
  private predicate?: Predicate;

  constructor(private readonly table: MongoTable) {}

  where(predicate: Predicate): this {
    this.predicate = predicate;
    return this;
  }

  then<TResult1 = any, TResult2 = never>(
    onfulfilled?: ((value: any) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return modelFor(this.table)
      .deleteMany(compilePredicate(this.predicate))
      .exec()
      .then(onfulfilled ?? undefined, onrejected ?? undefined);
  }
}

export const users = defineTable(UserModel);
export const apps = defineTable(AppModel);
export const logs = defineTable(LogModel);
export const passwordResetRequests = defineTable(PasswordResetRequestModel);
export const payments = defineTable(PaymentModel);
export const subscriptions = defineTable(SubscriptionModel);
export const pesapalSettings = defineTable(PesapalSettingsModel);

export async function pruneOldLogs(appId: string, keep = 500): Promise<void> {
  const oldLogs = await LogModel.find({ appId })
    .sort({ timestamp: -1 })
    .skip(keep)
    .select({ _id: 1 })
    .lean()
    .exec();
  if (oldLogs.length) {
    await LogModel.deleteMany({ _id: { $in: oldLogs.map((log) => log._id) } }).exec();
  }
}

export const db = {
  select: (selection?: Selection) => new SelectBuilder(selection),
  insert: (table: MongoTable) => new InsertBuilder(table),
  update: (table: MongoTable) => new UpdateBuilder(table),
  delete: (table: MongoTable) => new DeleteBuilder(table),
};

export function eq(column: ColumnRef, value: unknown): Predicate {
  return { kind: "comparison", column, operator: "eq", value };
}

export function gt(column: ColumnRef, value: unknown): Predicate {
  return { kind: "comparison", column, operator: "gt", value };
}

export function gte(column: ColumnRef, value: unknown): Predicate {
  return { kind: "comparison", column, operator: "gte", value };
}

export function lt(column: ColumnRef, value: unknown): Predicate {
  return { kind: "comparison", column, operator: "lt", value };
}

export function lte(column: ColumnRef, value: unknown): Predicate {
  return { kind: "comparison", column, operator: "lte", value };
}

export function and(...conditions: Array<Predicate | undefined>): Predicate {
  return { kind: "logical", operator: "and", conditions: conditions.filter(Boolean) as Predicate[] };
}

export function or(...conditions: Array<Predicate | undefined>): Predicate {
  return { kind: "logical", operator: "or", conditions: conditions.filter(Boolean) as Predicate[] };
}

export function inArray(column: ColumnRef, values: unknown[]): Predicate {
  return { kind: "in", column, values };
}

export function asc(column: ColumnRef): SortTerm {
  return { column, direction: 1 };
}

export function desc(column: ColumnRef): SortTerm {
  return { column, direction: -1 };
}

export function sql<T = unknown>(
  strings: TemplateStringsArray,
  ..._values: unknown[]
): AggregateExpression {
  const expression = strings.join(" ").replace(/\s+/g, " ").trim().toLowerCase();
  if (/count\s*\(\s*\*\s*\)/.test(expression)) {
    return { __aggregate: true, kind: "count", asString: expression.includes("::text") };
  }

  const sum = expression.match(/sum\s*\(\s*([a-z_][a-z0-9_]*)\s*\)/);
  if (sum) {
    const field = sum[1].replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());
    return {
      __aggregate: true,
      kind: "sum",
      field,
      asString: expression.includes("::text"),
    };
  }

  throw new Error(`Unsupported SQL aggregate in MongoDB adapter: ${expression}`);
}
