import type { Owner } from "@/features/access/domain/owner";
import { type CommandName, commandDef } from "../domain/commands";
import { LIMITS } from "../domain/limits";
import { ruleDef } from "../domain/rules";
import { containsPattern } from "../domain/search";
import type {
  AccountDetail,
  AccountKind,
  AccountStatus,
  AccountView,
  AlertView,
  ApprovalView,
  AuditEventView,
  AuditPage,
  CardAuthView,
  CardView,
  ConfirmationView,
  CustomerDetail,
  CustomerSummary,
  DisputeView,
  HoldView,
  InstalmentView,
  LedgerEntryView,
  LoanDetail,
  LoanStatus,
  LoanView,
  NotificationView,
  OperationsView,
  OverviewView,
  PayeeView,
  PaymentStatus,
  PaymentView,
  RuleHistoryView,
  RulesView,
  SpendingSummary,
  StandingOrderView,
  StatementBody,
  StatementSummary,
  StatementView,
  TransactionView,
  TrialBalanceView,
  WorkflowRunView,
} from "../domain/views";
import { bankNow, bankToday, type Db, sql } from "./client";
import { NotFoundError } from "./errors";
import { loadRulebook, ruleHistory } from "./rulebook";

/**
 * The reads. Every one is scoped to the Owner in its query: an id from
 * another bank finds nothing. Called by the GET routes and by the MCP tools
 * through `runRead` in engine.ts.
 */

const count = sql<number>`count(*)::int`;

/** Every account with its balance and its customer's name, as `AccountView`. */
const accounts = (db: Db) =>
  db
    .selectFrom("bank.accounts as a")
    .innerJoin("bank.account_balances as b", "b.accountId", "a.id")
    .leftJoin("bank.customers as c", "c.id", "a.customerId")
    .select((eb) => [
      "a.id",
      "a.customerId",
      "c.name as customerName",
      "a.number",
      "a.kind",
      "a.name",
      "a.status",
      eb
        .case()
        .when("a.normalSide", "=", "C")
        .then(eb("b.credits", "-", eb.ref("b.debits")))
        .else(eb("b.debits", "-", eb.ref("b.credits")))
        .end()
        .$notNull()
        .as("balance"),
      "b.held",
      eb
        .case()
        .when("a.kind", "in", ["current", "savings"])
        .then(
          sql<number>`${eb.ref("b.credits")} - ${eb.ref("b.debits")} - ${eb.ref("b.held")} + ${eb.ref("a.overdraftLimit")}`,
        )
        .else(eb.lit(0))
        .end()
        .$notNull()
        .as("available"),
      "a.overdraftLimit",
      "a.rateBps",
      "a.interestAccrued",
      "a.termMonths",
      "a.maturesOn",
      "a.openedOn",
      "a.closedOn",
    ])
    .$narrowType<{ kind: AccountKind; status: AccountStatus }>();

export async function accountsOf(
  db: Db,
  owner: Owner,
  customerId: string,
): Promise<AccountView[]> {
  return accounts(db)
    .where("a.owner", "=", owner)
    .where("a.customerId", "=", customerId)
    .where("a.kind", "<>", "loan")
    .orderBy("a.openedOn")
    .orderBy("a.number")
    .execute();
}

export async function accountById(
  db: Db,
  owner: Owner,
  accountId: string,
): Promise<AccountView> {
  const account = await accounts(db)
    .where("a.owner", "=", owner)
    .where("a.id", "=", accountId)
    .executeTakeFirst();
  if (!account) throw new NotFoundError("That account is not in this bank.");
  return account;
}

export async function accountByNumber(
  db: Db,
  owner: Owner,
  number: string,
): Promise<AccountView | null> {
  const account = await accounts(db)
    .where("a.owner", "=", owner)
    .where("a.number", "=", number)
    .executeTakeFirst();
  return account ?? null;
}

/** Customers with their open accounts and deposits, as `CustomerSummary`. */
const customers = (db: Db) =>
  db
    .selectFrom("bank.customers as c")
    .select((eb) => [
      "c.id",
      "c.number",
      "c.name",
      "c.email",
      "c.occupation",
      "c.kycStatus",
      "c.risk",
      "c.isSeed",
      "c.createdAt",
      eb
        .selectFrom("bank.accounts as a")
        .select(count.as("count"))
        .whereRef("a.customerId", "=", "c.id")
        .where("a.kind", "<>", "loan")
        .where("a.status", "<>", "closed")
        .$asScalar()
        .$notNull()
        .as("accounts"),
      sql<number>`coalesce(${eb
        .selectFrom("bank.accounts as a")
        .innerJoin("bank.account_balances as b", "b.accountId", "a.id")
        .select((sub) =>
          sql<number>`sum(${sub.ref("b.credits")} - ${sub.ref("b.debits")})::bigint`.as(
            "sum",
          ),
        )
        .whereRef("a.customerId", "=", "c.id")
        .where("a.kind", "in", ["current", "savings", "term"])}, 0)`.as(
        "deposits",
      ),
    ])
    .$narrowType<{
      kycStatus: CustomerSummary["kycStatus"];
      risk: CustomerSummary["risk"];
    }>();

async function overview(db: Db, owner: Owner): Promise<OverviewView> {
  const row = await db
    .selectFrom("bank.banks as k")
    .select((eb) => [
      "k.name as bankName",
      bankNow(owner).as("bankNow"),
      bankToday(owner).as("bankDate"),
      "k.eodThrough",
      sql<number>`(${eb.ref("k.clockOffsetSeconds")} / 86400)::int`.as(
        "daysAhead",
      ),
      eb
        .selectFrom("bank.customers")
        .select(count.as("count"))
        .where("owner", "=", owner)
        .$asScalar()
        .$notNull()
        .as("customers"),
      eb
        .selectFrom("bank.accounts")
        .select(count.as("count"))
        .where("owner", "=", owner)
        .where("kind", "in", ["current", "savings", "term"])
        .where("status", "<>", "closed")
        .$asScalar()
        .$notNull()
        .as("accounts"),
      sql<number>`coalesce(${eb
        .selectFrom("bank.accounts as a")
        .innerJoin("bank.account_balances as b", "b.accountId", "a.id")
        .select((sub) =>
          sql<number>`sum(${sub.ref("b.credits")} - ${sub.ref("b.debits")})::bigint`.as(
            "sum",
          ),
        )
        .where("a.owner", "=", owner)
        .where("a.kind", "in", ["current", "savings", "term"])}, 0)`.as(
        "deposits",
      ),
      sql<number>`coalesce(${eb
        .selectFrom("bank.accounts as a")
        .innerJoin("bank.account_balances as b", "b.accountId", "a.id")
        .select((sub) =>
          sql<number>`sum(${sub.ref("b.debits")} - ${sub.ref("b.credits")})::bigint`.as(
            "sum",
          ),
        )
        .where("a.owner", "=", owner)
        .where("a.kind", "=", "loan")}, 0)`.as("loansOutstanding"),
      eb
        .selectFrom("bank.alerts")
        .select(count.as("count"))
        .where("owner", "=", owner)
        .where("status", "=", "open")
        .$asScalar()
        .$notNull()
        .as("openAlerts"),
      eb
        .selectFrom("bank.approvals")
        .select(count.as("count"))
        .where("owner", "=", owner)
        .where("status", "=", "pending")
        .$asScalar()
        .$notNull()
        .as("pendingApprovals"),
      eb
        .selectFrom("bank.confirmations")
        .select(count.as("count"))
        .where("owner", "=", owner)
        .where("status", "=", "pending")
        .where("expiresAt", ">", sql<string>`now()`)
        .$asScalar()
        .$notNull()
        .as("pendingConfirmations"),
      eb
        .selectFrom("bank.notifications")
        .select(count.as("count"))
        .where("owner", "=", owner)
        .where("readAt", "is", null)
        .$asScalar()
        .$notNull()
        .as("unreadNotifications"),
      eb
        .selectFrom("bank.workflow_runs")
        .select(count.as("count"))
        .where("owner", "=", owner)
        .where("status", "in", ["running", "sleeping", "waiting"])
        .$asScalar()
        .$notNull()
        .as("activeWorkflows"),
      eb
        .selectFrom("bank.outbox")
        .select(count.as("count"))
        .where("owner", "=", owner)
        .where("status", "in", ["pending", "dispatched"])
        .$asScalar()
        .$notNull()
        .as("outboxDepth"),
    ])
    .where("k.owner", "=", owner)
    .executeTakeFirst();
  if (!row) throw new NotFoundError("This bank has not been opened yet.");
  return row;
}

async function listCustomers(
  db: Db,
  owner: Owner,
  input: { search?: string },
): Promise<{ customers: CustomerSummary[] }> {
  const search = input.search?.trim();
  let query = customers(db).where("c.owner", "=", owner);
  if (search) {
    query = query.where((eb) =>
      eb.or([
        eb("c.name", "ilike", `%${search.replace(/[%_\\]/g, "")}%`),
        eb("c.number", "=", search.toUpperCase()),
      ]),
    );
  }
  return {
    customers: await query
      .orderBy("c.createdAt")
      .orderBy("c.number")
      .limit(100)
      .execute(),
  };
}

/** Cards with their account's number, as `CardView`. */
const cards = (db: Db) =>
  db
    .selectFrom("bank.cards as k")
    .innerJoin("bank.accounts as a", "a.id", "k.accountId")
    .select([
      "k.id",
      "k.customerId",
      "k.accountId",
      "a.number as accountNumber",
      "k.lastFour",
      "k.nameOnCard",
      "k.expiresOn",
      "k.status",
      "k.perTransactionLimit",
      "k.dailyLimit",
      "k.onlineEnabled",
      "k.issuedOn",
    ])
    .$narrowType<{ status: CardView["status"] }>();

/** Loans with their customer's name, outstanding balance and next due date, as `LoanView`. */
const loans = (db: Db) =>
  db
    .selectFrom("bank.loans as l")
    .innerJoin("bank.customers as c", "c.id", "l.customerId")
    .select((eb) => [
      "l.id",
      "l.customerId",
      "c.name as customerName",
      "l.number",
      "l.purpose",
      "l.principal",
      "l.rateBps",
      "l.termMonths",
      "l.monthlyPayment",
      "l.status",
      eb.fn
        .coalesce(
          eb
            .selectFrom("bank.account_balances as b")
            .select((sub) =>
              sub(sub.ref("b.debits"), "-", sub.ref("b.credits")).as("net"),
            )
            .whereRef("b.accountId", "=", "l.loanAccountId")
            .$asScalar(),
          eb.lit(0),
        )
        .$notNull()
        .as("outstanding"),
      "l.arrears",
      "l.disburseAccountId",
      "l.appliedOn",
      "l.disbursedOn",
      eb
        .selectFrom("bank.loan_instalments as i")
        .select((sub) => sub.fn.min("i.dueOn").as("dueOn"))
        .whereRef("i.loanId", "=", "l.id")
        .where("i.status", "<>", "paid")
        .$asScalar()
        .as("nextDueOn"),
    ])
    .$narrowType<{ status: LoanStatus }>();

async function getCustomer(
  db: Db,
  owner: Owner,
  input: { customerId: string },
): Promise<CustomerDetail> {
  const id = input.customerId;
  // Every part is scoped to the Owner, so they run together; no customer, no answer.
  const [customer, accounts, cardRows, loanRows, payees, standingOrders] =
    await Promise.all([
      customers(db)
        .select([
          "c.phone",
          "c.address",
          "c.dateOfBirth",
          "c.monthlyIncome",
          "c.kycNote",
        ])
        .where("c.owner", "=", owner)
        .where("c.id", "=", id)
        .executeTakeFirst(),
      accountsOf(db, owner, id),
      cards(db)
        .where("k.owner", "=", owner)
        .where("k.customerId", "=", id)
        .orderBy("k.createdAt")
        .execute(),
      loans(db)
        .where("l.owner", "=", owner)
        .where("l.customerId", "=", id)
        .orderBy("l.createdAt", "desc")
        .execute(),
      db
        .selectFrom("bank.payees")
        .select([
          "id",
          "customerId",
          "name",
          "kind",
          "bankCode",
          "accountNumber",
          "reference",
          "firstPaidOn",
          "createdOn",
        ])
        .where("owner", "=", owner)
        .where("customerId", "=", id)
        .where("removedAt", "is", null)
        .orderBy("createdAt")
        .$narrowType<{ kind: PayeeView["kind"] }>()
        .execute(),
      db
        .selectFrom("bank.standing_orders as s")
        .innerJoin("bank.accounts as fa", "fa.id", "s.fromAccountId")
        .leftJoin("bank.accounts as ta", "ta.id", "s.toAccountId")
        .leftJoin("bank.payees as p", "p.id", "s.payeeId")
        .select((eb) => [
          "s.id",
          "s.fromAccountId",
          "fa.number as fromNumber",
          sql<string>`coalesce(${eb.ref("ta.number")}, ${eb.ref("p.name")} || ' (' || ${eb.ref("p.bankCode")} || ' ' || ${eb.ref("p.accountNumber")} || ')')`.as(
            "to",
          ),
          "s.amount",
          "s.frequency",
          "s.nextRunOn",
          "s.endsOn",
          "s.reference",
          "s.status",
          "s.runs",
          "s.lastResult",
        ])
        .where("s.owner", "=", owner)
        .where("fa.customerId", "=", id)
        .orderBy("s.status")
        .orderBy("s.nextRunOn")
        .$narrowType<{
          frequency: StandingOrderView["frequency"];
          status: StandingOrderView["status"];
        }>()
        .execute(),
    ]);
  if (!customer) throw new NotFoundError("That customer is not in this bank.");
  return {
    customer,
    accounts,
    cards: cardRows,
    loans: loanRows,
    payees,
    standingOrders,
  };
}

export async function transactionsOf(
  db: Db,
  owner: Owner,
  input: {
    accountId: string;
    limit?: number;
    beforeId?: number;
    query?: string;
  },
): Promise<TransactionView[]> {
  const limit = input.limit ?? 25;
  const postings = db
    .selectFrom("bank.postings as p")
    .innerJoin("bank.journal_entries as e", "e.id", "p.entryId")
    .innerJoin("bank.accounts as a", "a.id", "p.accountId")
    .select((eb) => [
      "p.id",
      "p.entryId",
      "e.entryDate as date",
      "e.createdAt as at",
      "e.kind",
      "e.description",
      eb
        .case()
        .when("p.direction", "=", eb.ref("a.normalSide"))
        .then(sql<TransactionView["direction"]>`'in'`)
        .else(sql<TransactionView["direction"]>`'out'`)
        .end()
        .$notNull()
        .as("direction"),
      "p.amount",
      sql<number>`sum(case when ${eb.ref("p.direction")} = ${eb.ref("a.normalSide")} then ${eb.ref("p.amount")} else -${eb.ref("p.amount")} end)
        over (order by ${eb.ref("p.id")})::bigint`.as("balanceAfter"),
      eb
        .exists(
          eb
            .selectFrom("bank.disputes as d")
            .select(sql<number>`1`.as("one"))
            .whereRef("d.entryId", "=", "p.entryId")
            .whereRef("d.accountId", "=", "p.accountId"),
        )
        .as("disputed"),
    ])
    .where("p.owner", "=", owner)
    .where("p.accountId", "=", input.accountId);
  let query = db.selectFrom(postings.as("t")).selectAll();
  if (input.beforeId) query = query.where("t.id", "<", input.beforeId);
  // Filtered outside the window, so the running balance stays the account's.
  if (input.query) {
    query = query.where(
      sql<boolean>`${sql.ref("t.description")} ilike ${containsPattern(input.query)} escape '\\'`,
    );
  }
  return query
    .orderBy("t.id", "desc")
    .limit(limit)
    .$narrowType<{ disputed: boolean }>()
    .execute();
}

const holdColumns = [
  "h.id",
  "h.accountId",
  "h.amount",
  "h.kind",
  "h.ref",
  "h.status",
  "h.placedOn",
  "h.expiresOn",
] as const;

type HoldWords = { kind: HoldView["kind"]; status: HoldView["status"] };

async function getAccount(
  db: Db,
  owner: Owner,
  input: { accountId: string },
): Promise<AccountDetail> {
  const id = input.accountId;
  // Every part is scoped to the Owner, so they run together; `accountById` refuses another's.
  const [account, holds, transactions, cardRows] = await Promise.all([
    accountById(db, owner, id),
    db
      .selectFrom("bank.holds as h")
      .select(holdColumns)
      .where("h.owner", "=", owner)
      .where("h.accountId", "=", id)
      .where("h.status", "=", "active")
      .orderBy("h.createdAt", "desc")
      .$narrowType<HoldWords>()
      .execute(),
    transactionsOf(db, owner, { accountId: id }),
    cards(db)
      .where("k.owner", "=", owner)
      .where("k.accountId", "=", id)
      .orderBy("k.createdAt")
      .execute(),
  ]);
  return { account, holds, transactions, cards: cardRows };
}

async function spendingSummary(
  db: Db,
  owner: Owner,
  input: { accountId: string; months?: number },
): Promise<SpendingSummary> {
  await accountById(db, owner, input.accountId);
  const rows = await db
    .selectFrom("bank.postings as p")
    .innerJoin("bank.journal_entries as e", "e.id", "p.entryId")
    .innerJoin("bank.accounts as a", "a.id", "p.accountId")
    .select((eb) => [
      sql<string>`to_char(${eb.ref("e.entryDate")}, 'YYYY-MM')`.as("month"),
      "e.kind",
      sql<number>`coalesce(sum(${eb.ref("p.amount")}) filter (where ${eb.ref("p.direction")} = ${eb.ref("a.normalSide")}), 0)::bigint`.as(
        "moneyIn",
      ),
      sql<number>`coalesce(sum(${eb.ref("p.amount")}) filter (where ${eb.ref("p.direction")} <> ${eb.ref("a.normalSide")}), 0)::bigint`.as(
        "moneyOut",
      ),
    ])
    .where("p.owner", "=", owner)
    .where("p.accountId", "=", input.accountId)
    .where(
      "e.entryDate",
      ">",
      sql<string>`(${bankToday(owner)} - make_interval(months => ${input.months ?? 6}))::date`,
    )
    .groupBy([sql`1`, sql`2`])
    .orderBy(sql`1`)
    .orderBy(sql`2`)
    .execute();
  const months = new Map<string, SpendingSummary["months"][number]>();
  for (const row of rows) {
    const month = months.get(row.month) ?? {
      month: row.month,
      moneyIn: 0,
      moneyOut: 0,
      byKind: {},
    };
    month.moneyIn += row.moneyIn;
    month.moneyOut += row.moneyOut;
    month.byKind[row.kind] =
      (month.byKind[row.kind] ?? 0) + row.moneyIn - row.moneyOut;
    months.set(row.month, month);
  }
  return { accountId: input.accountId, months: [...months.values()] };
}

/** Payments with the numbers of the accounts they move between, as `PaymentView`. */
const payments = (db: Db) =>
  db
    .selectFrom("bank.payments as p")
    .leftJoin("bank.accounts as fa", "fa.id", "p.fromAccountId")
    .leftJoin("bank.accounts as ta", "ta.id", "p.toAccountId")
    .select([
      "p.id",
      "p.kind",
      "p.fromAccountId",
      "fa.number as fromNumber",
      "p.toAccountId",
      "ta.number as toNumber",
      "p.counterparty",
      "p.amount",
      "p.fee",
      "p.reference",
      "p.status",
      "p.statusReason",
      "p.submittedOn",
      "p.settlesOn",
      "p.settledOn",
      "p.entryId",
      "p.via",
      "p.createdAt",
    ])
    .$narrowType<{ kind: PaymentView["kind"]; status: PaymentStatus }>();

export async function paymentById(
  db: Db,
  owner: Owner,
  paymentId: string,
): Promise<PaymentView> {
  const payment = await payments(db)
    .where("p.owner", "=", owner)
    .where("p.id", "=", paymentId)
    .executeTakeFirst();
  if (!payment) throw new NotFoundError("That payment is not in this bank.");
  return payment;
}

async function listPayments(
  db: Db,
  owner: Owner,
  input: { customerId?: string; status?: string; limit?: number },
): Promise<{ payments: PaymentView[] }> {
  let query = payments(db).where("p.owner", "=", owner);
  const customerId = input.customerId;
  if (customerId) {
    query = query.where((eb) =>
      eb.or([
        eb("fa.customerId", "=", customerId),
        eb("ta.customerId", "=", customerId),
      ]),
    );
  }
  if (input.status) query = query.where("p.status", "=", input.status);
  return {
    payments: await query
      .orderBy("p.createdAt", "desc")
      .limit(input.limit ?? LIMITS.pageSize)
      .execute(),
  };
}

async function listCardActivity(
  db: Db,
  owner: Owner,
  input: { cardId: string; limit?: number },
): Promise<{ card: CardView; activity: CardAuthView[] }> {
  const [card, activity] = await Promise.all([
    cards(db)
      .where("k.owner", "=", owner)
      .where("k.id", "=", input.cardId)
      .executeTakeFirst(),
    db
      .selectFrom("bank.card_authorisations")
      .select([
        "id",
        "cardId",
        "merchant",
        "category",
        "channel",
        "amount",
        "status",
        "declineCode",
        "declineReason",
        "authorisedOn",
        "settledOn",
        "createdAt",
      ])
      .where("owner", "=", owner)
      .where("cardId", "=", input.cardId)
      .orderBy("createdAt", "desc")
      .limit(input.limit ?? LIMITS.pageSize)
      .$narrowType<{
        channel: CardAuthView["channel"];
        status: CardAuthView["status"];
      }>()
      .execute(),
  ]);
  if (!card) throw new NotFoundError("That card is not in this bank.");
  return { card, activity };
}

async function listLoans(
  db: Db,
  owner: Owner,
  input: { customerId?: string },
): Promise<{ loans: LoanView[] }> {
  let query = loans(db).where("l.owner", "=", owner);
  if (input.customerId)
    query = query.where("l.customerId", "=", input.customerId);
  return {
    loans: await query.orderBy("l.createdAt", "desc").limit(100).execute(),
  };
}

async function getLoan(
  db: Db,
  owner: Owner,
  input: { loanId: string },
): Promise<LoanDetail> {
  const [loan, schedule] = await Promise.all([
    loans(db)
      .select(["l.declaredIncome", "l.declaredExpenses", "l.decision"])
      .where("l.owner", "=", owner)
      .where("l.id", "=", input.loanId)
      .$narrowType<{ decision: LoanDetail["decision"] }>()
      .executeTakeFirst(),
    db
      .selectFrom("bank.loan_instalments")
      .select([
        "n",
        "dueOn",
        "principal",
        "interest",
        "payment",
        "balanceAfter",
        "status",
        "paidOn",
      ])
      .where("owner", "=", owner)
      .where("loanId", "=", input.loanId)
      .orderBy("n")
      .$narrowType<{ status: InstalmentView["status"] }>()
      .execute(),
  ]);
  if (!loan) throw new NotFoundError("That loan is not in this bank.");
  return { ...loan, schedule };
}

async function listNotifications(
  db: Db,
  owner: Owner,
  input: { customerId?: string; unreadOnly?: boolean; limit?: number },
): Promise<{ notifications: NotificationView[] }> {
  let query = db
    .selectFrom("bank.notifications as n")
    .leftJoin("bank.customers as c", "c.id", "n.customerId")
    .select([
      "n.id",
      "n.customerId",
      "c.name as customerName",
      "n.kind",
      "n.title",
      "n.body",
      "n.delivered",
      "n.readAt",
      "n.bankTime",
    ])
    .where("n.owner", "=", owner);
  if (input.customerId)
    query = query.where("n.customerId", "=", input.customerId);
  if (input.unreadOnly) query = query.where("n.readAt", "is", null);
  return {
    notifications: await query
      .orderBy("n.createdAt", "desc")
      .limit(input.limit ?? LIMITS.pageSize)
      .$narrowType<{ delivered: NotificationView["delivered"] }>()
      .execute(),
  };
}

/** Statements with their closing balance read from the frozen body. */
const statements = (db: Db) =>
  db
    .selectFrom("bank.statements")
    .select((eb) => [
      "id",
      "accountId",
      "periodStart",
      "periodEnd",
      sql<number>`(${eb.ref("body")} ->> 'closingBalance')::bigint`.as(
        "closingBalance",
      ),
      "createdAt",
    ]);

async function listStatements(
  db: Db,
  owner: Owner,
  input: { accountId: string },
): Promise<{ statements: StatementSummary[] }> {
  return {
    statements: await statements(db)
      .where("owner", "=", owner)
      .where("accountId", "=", input.accountId)
      .orderBy("periodStart", "desc")
      .execute(),
  };
}

async function getStatement(
  db: Db,
  owner: Owner,
  input: { statementId: string },
): Promise<StatementView> {
  const statement = await statements(db)
    .select("body")
    .where("owner", "=", owner)
    .where("id", "=", input.statementId)
    .$narrowType<{ body: StatementBody }>()
    .executeTakeFirst();
  if (!statement)
    throw new NotFoundError("That statement is not in this bank.");
  return statement;
}

async function listDisputes(
  db: Db,
  owner: Owner,
  input: { customerId?: string },
): Promise<{ disputes: DisputeView[] }> {
  let query = db
    .selectFrom("bank.disputes as d")
    .innerJoin("bank.customers as c", "c.id", "d.customerId")
    .innerJoin("bank.accounts as a", "a.id", "d.accountId")
    .select([
      "d.id",
      "d.customerId",
      "c.name as customerName",
      "d.accountId",
      "a.number as accountNumber",
      "d.entryId",
      "d.amount",
      "d.reason",
      "d.detail",
      "d.status",
      "d.resolutionNote",
      "d.openedOn",
      "d.resolvedOn",
    ])
    .where("d.owner", "=", owner);
  if (input.customerId)
    query = query.where("d.customerId", "=", input.customerId);
  return {
    disputes: await query
      .orderBy("d.createdAt", "desc")
      .limit(100)
      .$narrowType<{ status: DisputeView["status"] }>()
      .execute(),
  };
}

const SECTION: Record<string, string> = {
  "1": "asset",
  "2": "liability",
  "3": "equity",
  "4": "income",
  "5": "expense",
};

export async function trialBalance(
  db: Db,
  owner: Owner,
): Promise<TrialBalanceView> {
  const [rows, reconciliation, counts] = await Promise.all([
    db
      .selectFrom("bank.accounts as a")
      .innerJoin("bank.account_balances as b", "b.accountId", "a.id")
      .select([
        "a.id as accountId",
        "a.number",
        "a.name",
        "a.kind",
        "a.glCode",
        "a.normalSide",
        "b.debits",
        "b.credits",
      ])
      .where("a.owner", "=", owner)
      .orderBy(
        (eb) =>
          sql`coalesce(${eb.ref("a.glCode")}, case ${eb.ref("a.kind")} when 'loan' then '1300' else '2000' end)`,
      )
      .orderBy("a.number")
      .$narrowType<{ kind: AccountKind; normalSide: "D" | "C" }>()
      .execute(),
    // `bank.reconcile(p_owner) returns table(account_id uuid, number text,
    // problem text, materialised bigint, ledger bigint)`: the accounts whose
    // balance is not the sum of their postings.
    sql<TrialBalanceView["reconciliation"][number]>`
      select number, problem, materialised, ledger from bank.reconcile(${owner})`
      .execute(db)
      .then((result) => result.rows),
    db
      .selectNoFrom((eb) => [
        eb
          .selectFrom("bank.journal_entries")
          .select(count.as("count"))
          .where("owner", "=", owner)
          .$asScalar()
          .$notNull()
          .as("entries"),
        eb
          .selectFrom("bank.postings")
          .select(count.as("count"))
          .where("owner", "=", owner)
          .$asScalar()
          .$notNull()
          .as("postings"),
      ])
      .executeTakeFirst(),
  ]);
  const totalDebits = rows.reduce((sum, row) => sum + row.debits, 0);
  const totalCredits = rows.reduce((sum, row) => sum + row.credits, 0);
  return {
    rows: rows.map((row) => ({
      accountId: row.accountId,
      number: row.number,
      name: row.name,
      kind: row.kind,
      section:
        row.kind === "loan"
          ? "asset"
          : row.kind === "gl"
            ? (SECTION[row.glCode?.[0] ?? ""] ?? "other")
            : "liability",
      debits: row.debits,
      credits: row.credits,
      balance:
        row.normalSide === "D"
          ? row.debits - row.credits
          : row.credits - row.debits,
    })),
    totalDebits,
    totalCredits,
    balanced: totalDebits === totalCredits,
    reconciliation,
    entries: counts?.entries ?? 0,
    postings: counts?.postings ?? 0,
  };
}

async function listLedger(
  db: Db,
  owner: Owner,
  input: { limit?: number; beforeId?: number; accountId?: string },
): Promise<{ entries: LedgerEntryView[]; nextBeforeId: number | null }> {
  const limit = input.limit ?? 30;
  let query = db
    .selectFrom("bank.journal_entries as e")
    .select((eb) => [
      "e.id",
      "e.entryDate as date",
      "e.createdAt as at",
      "e.kind",
      "e.description",
      "e.via",
      "e.reversesEntryId",
      eb
        .selectFrom("bank.postings as p")
        .innerJoin("bank.accounts as a", "a.id", "p.accountId")
        .select((sub) =>
          sql<LedgerEntryView["postings"]>`jsonb_agg(jsonb_build_object(
              'accountId', ${sub.ref("p.accountId")}, 'number', ${sub.ref("a.number")},
              'name', ${sub.ref("a.name")}, 'direction', ${sub.ref("p.direction")},
              'amount', ${sub.ref("p.amount")}) order by ${sub.ref("p.id")})`.as(
            "postings",
          ),
        )
        .whereRef("p.entryId", "=", "e.id")
        .$asScalar()
        // An entry has at least two postings (the database refuses fewer).
        .$notNull()
        .as("postings"),
    ])
    .where("e.owner", "=", owner);
  if (input.beforeId) query = query.where("e.id", "<", input.beforeId);
  const accountId = input.accountId;
  if (accountId) {
    query = query.where((eb) =>
      eb.exists(
        eb
          .selectFrom("bank.postings as x")
          .select(sql<number>`1`.as("one"))
          .whereRef("x.entryId", "=", "e.id")
          .where("x.accountId", "=", accountId),
      ),
    );
  }
  const entries = await query
    .orderBy("e.id", "desc")
    .limit(limit + 1)
    .execute();
  const page = entries.slice(0, limit);
  return {
    entries: page,
    nextBeforeId: entries.length > limit ? (page.at(-1)?.id ?? null) : null,
  };
}

async function operations(db: Db, owner: Owner): Promise<OperationsView> {
  const [byTopic, recent, workflows, holds, clearing] = await Promise.all([
    db
      .selectFrom("bank.outbox")
      .select(["topic", "status", count.as("count")])
      .where("owner", "=", owner)
      .groupBy(["topic", "status"])
      .execute(),
    db
      .selectFrom("bank.outbox")
      .select(["id", "topic", "status", "attempts", "createdAt"])
      .where("owner", "=", owner)
      .orderBy("id", "desc")
      .limit(12)
      .execute(),
    db
      .selectFrom("bank.workflow_runs")
      .select([
        "id",
        "kind",
        "subject",
        "status",
        "wakeAt",
        "steps",
        "detail",
        "startedAt",
        "endedAt",
      ])
      .where("owner", "=", owner)
      .orderBy(
        (eb) => eb("status", "in", ["running", "sleeping", "waiting"]),
        "desc",
      )
      .orderBy("startedAt", "desc")
      .limit(40)
      .$narrowType<{
        status: WorkflowRunView["status"];
        steps: WorkflowRunView["steps"];
      }>()
      .execute(),
    db
      .selectFrom("bank.holds as h")
      .innerJoin("bank.accounts as a", "a.id", "h.accountId")
      .select([...holdColumns, "a.number as accountNumber"])
      .where("h.owner", "=", owner)
      .where("h.status", "=", "active")
      .orderBy("h.createdAt", "desc")
      .limit(50)
      .$narrowType<HoldWords>()
      .execute(),
    payments(db)
      .where("p.owner", "=", owner)
      .where("p.status", "in", ["clearing", "held"])
      .orderBy("p.createdAt", "desc")
      .limit(50)
      .execute(),
  ]);
  const countOf = (status: string) =>
    byTopic
      .filter((row) => row.status === status)
      .reduce((sum, row) => sum + row.count, 0);
  const topics = [...new Set(byTopic.map((row) => row.topic))].sort();
  return {
    outbox: {
      pending: countOf("pending"),
      dispatched: countOf("dispatched"),
      done: countOf("done"),
      failed: countOf("failed"),
      byTopic: topics.map((topic) => ({
        topic,
        waiting: byTopic
          .filter(
            (row) =>
              row.topic === topic &&
              ["pending", "dispatched"].includes(row.status),
          )
          .reduce((sum, row) => sum + row.count, 0),
        done: byTopic
          .filter((row) => row.topic === topic && row.status === "done")
          .reduce((sum, row) => sum + row.count, 0),
      })),
      recent,
    },
    workflows,
    holds,
    clearing,
  };
}

async function listAlerts(
  db: Db,
  owner: Owner,
  input: { status?: string },
): Promise<{ alerts: AlertView[] }> {
  let query = db
    .selectFrom("bank.alerts as al")
    .leftJoin("bank.customers as c", "c.id", "al.customerId")
    .leftJoin("bank.accounts as a", "a.id", "al.accountId")
    .leftJoin("bank.payments as p", "p.id", "al.paymentId")
    .leftJoin("bank.staff as s", "s.id", "al.decidedBy")
    .select((eb) => [
      "al.id",
      "al.customerId",
      "c.name as customerName",
      "a.number as accountNumber",
      "al.paymentId",
      sql<
        AlertView["payment"]
      >`case when ${eb.ref("p.id")} is null then null else jsonb_build_object(
        'amount', ${eb.ref("p.amount")}, 'counterparty', ${eb.ref("p.counterparty")},
        'status', ${eb.ref("p.status")}, 'kind', ${eb.ref("p.kind")}) end`.as(
        "payment",
      ),
      "al.severity",
      "al.holding",
      "al.findings",
      "al.summary",
      "al.status",
      "s.name as decidedByName",
      "al.decisionNote",
      "al.raisedAt",
      "al.reviewBy",
      "al.decidedAt",
    ])
    .where("al.owner", "=", owner);
  if (input.status) query = query.where("al.status", "=", input.status);
  return {
    alerts: await query
      .orderBy((eb) => eb("al.status", "=", "open"), "desc")
      .orderBy("al.createdAt", "desc")
      .limit(100)
      .$narrowType<{
        severity: AlertView["severity"];
        findings: AlertView["findings"];
        status: AlertView["status"];
      }>()
      .execute(),
  };
}

async function listApprovals(
  db: Db,
  owner: Owner,
  input: { status?: string },
): Promise<{ approvals: ApprovalView[] }> {
  let query = db
    .selectFrom("bank.approvals as ap")
    .leftJoin("bank.staff as rs", "rs.id", "ap.requestedBy")
    .leftJoin("bank.staff as ds", "ds.id", "ap.decidedBy")
    .select([
      "ap.id",
      "ap.command",
      "ap.summary",
      "ap.reason",
      "ap.amount",
      "ap.requestedBy",
      "rs.name as requestedByName",
      "ap.requestedVia",
      "ap.status",
      "ds.name as decidedByName",
      "ap.decisionNote",
      "ap.createdAt",
      "ap.decidedAt",
    ])
    .where("ap.owner", "=", owner);
  if (input.status) query = query.where("ap.status", "=", input.status);
  const rows = await query
    .orderBy((eb) => eb("ap.status", "=", "pending"), "desc")
    .orderBy("ap.createdAt", "desc")
    .limit(100)
    // The maker is a Staff member of this bank (a foreign key), so the name is there.
    .$narrowType<{ requestedByName: string; status: ApprovalView["status"] }>()
    .execute();
  return {
    approvals: rows.map((row) => ({
      ...row,
      commandTitle: commandDef(row.command)?.title ?? row.command,
    })),
  };
}

export async function listConfirmations(
  db: Db,
  owner: Owner,
  input: { sessionId?: string } = {},
): Promise<{ confirmations: ConfirmationView[] }> {
  let query = db
    .selectFrom("bank.confirmations")
    .select((eb) => [
      "id",
      "command",
      "summary",
      "requestedVia",
      "staffId",
      "sessionId",
      eb
        .case()
        .when(
          eb.and([
            eb("status", "=", "pending"),
            eb("expiresAt", "<=", sql<string>`now()`),
          ]),
        )
        .then("expired")
        .else(eb.ref("status"))
        .end()
        .$notNull()
        .as("status"),
      sql<string | null>`${eb.ref("result")} ->> 'message'`.as("resultMessage"),
      "createdAt",
      "expiresAt",
    ])
    .where("owner", "=", owner);
  if (input.sessionId) query = query.where("sessionId", "=", input.sessionId);
  const rows = await query
    .orderBy("createdAt", "desc")
    .limit(50)
    .$narrowType<{ status: ConfirmationView["status"] }>()
    .execute();
  return {
    confirmations: rows.map((row) => ({
      ...row,
      commandTitle: commandDef(row.command)?.title ?? row.command,
    })),
  };
}

async function listAudit(
  db: Db,
  owner: Owner,
  input: {
    beforeId?: number;
    action?: string;
    actorKind?: string;
    sessionId?: string;
    limit?: number;
  },
): Promise<AuditPage> {
  const limit = input.limit ?? LIMITS.auditPageSize;
  let query = db
    .selectFrom("bank.audit_events")
    .select([
      "id",
      "actorKind",
      "actorLabel",
      "via",
      "action",
      "targetKind",
      "targetId",
      "summary",
      "detail",
      "sessionId",
      "model",
      "inputTokens",
      "outputTokens",
      "costUsd",
      "bankTime",
      "createdAt",
    ])
    .where("owner", "=", owner);
  if (input.beforeId) query = query.where("id", "<", input.beforeId);
  if (input.action) query = query.where("action", "=", input.action);
  if (input.actorKind) query = query.where("actorKind", "=", input.actorKind);
  if (input.sessionId) query = query.where("sessionId", "=", input.sessionId);
  const rows = await query
    .orderBy("id", "desc")
    .limit(limit + 1)
    .$narrowType<{ actorKind: AuditEventView["actorKind"] }>()
    .execute();
  const page = rows.slice(0, limit).map(
    (row): AuditEventView => ({
      ...row,
      // `auditIn` writes an object (`redactDetail`), never another JSON value.
      detail: row.detail as AuditEventView["detail"],
      costUsd: row.costUsd === null ? null : Number(row.costUsd),
    }),
  );
  return {
    events: page,
    nextBeforeId: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
  };
}

async function listRules(db: Db, owner: Owner): Promise<RulesView> {
  return { rules: Object.values(await loadRulebook(db, owner)) };
}

async function getRuleHistory(
  db: Db,
  owner: Owner,
  input: { ruleId: string },
): Promise<RuleHistoryView> {
  if (!ruleDef(input.ruleId)) throw new NotFoundError("There is no such Rule.");
  return {
    ruleId: input.ruleId,
    versions: await ruleHistory(db, owner, input.ruleId),
  };
}

/** A read handler: the Owner's data for one validated input. */
type ReadHandler = (db: Db, owner: Owner, input: never) => Promise<unknown>;

/**
 * Reads that need more than the database (Growth reads GitHub) are added by
 * the server layer through this registry, so the engine stays free of Next.
 */
export const READS: Partial<Record<CommandName, ReadHandler>> = {
  get_overview: overview,
  list_customers: listCustomers,
  get_customer: getCustomer,
  get_account: getAccount,
  list_transactions: async (
    db,
    owner,
    input: {
      accountId: string;
      limit?: number;
      beforeId?: number;
      query?: string;
    },
  ) => {
    await accountById(db, owner, input.accountId);
    const transactions = await transactionsOf(db, owner, input);
    return { transactions };
  },
  spending_summary: spendingSummary,
  list_payments: listPayments,
  list_card_activity: listCardActivity,
  list_loans: listLoans,
  get_loan: getLoan,
  list_notifications: listNotifications,
  list_statements: listStatements,
  get_statement: getStatement,
  list_disputes: listDisputes,
  get_trial_balance: (db, owner) => trialBalance(db, owner),
  list_ledger: listLedger,
  get_operations: (db, owner) => operations(db, owner),
  list_alerts: listAlerts,
  list_approvals: listApprovals,
  list_confirmations: (db, owner) => listConfirmations(db, owner),
  list_audit: listAudit,
  list_rules: (db, owner) => listRules(db, owner),
  get_rule_history: getRuleHistory,
};

export { overview };
