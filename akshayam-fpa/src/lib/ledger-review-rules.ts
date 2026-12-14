/**
 * The Ledger Scrutiny Checklist, as data.
 *
 * Source: "Ledger Scrutiny Checklist.xlsx". The firm downloaded every ledger from the chart of accounts
 * and, for each account where routine or recurring entries are passed, wrote down what to check. The
 * workbook has two sheets and both are kept here:
 *
 *   - the detailed grid ("Sheet1"): head of expense or asset, vendor, one numbered rule per line, and a
 *     column per month of the year to tick off - `CHECKLIST_BLOCKS`;
 *   - the one-line-per-head summary ("Sheet1 (2)") - `SUMMARY_ITEMS`, each rolled up from the blocks;
 *   - the heads that have no rule written yet (the tail of the grid) - `UNRULED_HEADS`.
 *
 * Nothing here touches the database. An account is named as the ledger writes it (compared loosely: case,
 * spacing and punctuation are ignored, so "Building  maintainance" is "building maintainance"); the engine
 * in `reports/ledger-review.ts` finds it in the company's chart of accounts and runs the test against its
 * postings. A rule whose account is not in a company's chart is "not in this company's books", not a fault.
 *
 * A rule that cannot be tested from the ledger - it needs a document, a judgement or a figure from
 * outside - is `kind: "manual"` and carries the reason. It is shown as "manual check", never guessed.
 */

export type RuleStatus = "pass" | "exception" | "manual" | "na" | "pending";

/** Which side of an account a posting is looked for on. */
export type PostingSide = "debit" | "credit";

/** How often the rule falls due. */
export type Cadence =
  /** every month */
  | "monthly"
  /** every quarter (Apr-Jun, ...): the result lands on the quarter's first month */
  | "quarterly"
  /** in the month after each quarter ends (a quarter's incentive is booked the month after) */
  | "quarterly_after"
  /** every half year (Apr-Sep, Oct-Mar): the result lands on the half's last month */
  | "half_yearly"
  /** advance tax: by the 15th of June, September, December and March */
  | "advance_tax";

export type RuleTest =
  /** an entry is posted on the head's account(s) - "bill accounted", "provisional entry made" */
  | {
      kind: "posting";
      cadence: Cadence;
      side?: PostingSide;
      /** a posting must fall on or before this day of the due month (quarterly rent: the first week) */
      dueDay?: number;
      /** with several accounts: each one needs a posting, not just any of them */
      every?: boolean;
    }
  /** every bill booked on the head has been paid - a payment entry sits against it */
  | { kind: "payment" }
  /** every bill booked on the head has TDS deducted against it (a credit to TDS Payable) */
  | { kind: "tds" }
  /** the monthly total booked across the accounts equals the amount the checklist expects */
  | { kind: "fixed_total"; expected: number }
  /** a monthly entry on GST Payable naming the month it is for */
  | { kind: "gst_provision" }
  /** the GST for a month was paid from the bank on or before the due day of the next month */
  | { kind: "gst_payment"; dueDay: number }
  /** TDS deducted up to a month-end has been remitted by the due day of the next month */
  | { kind: "tds_remittance"; dueDay: number }
  /** a DSC token bought is moved to DSC expenses for the month */
  | { kind: "dsc_transfer" }
  /** a month's provision for depreciation has been passed */
  | { kind: "depreciation" }
  /** the Dues & Subscriptions entries for the month go through a credit card */
  | { kind: "card_subscription" }
  /** cannot be tested from the ledger */
  | { kind: "manual"; reason: string };

export interface ChecklistRule {
  /** the rule as the workbook words it */
  text: string;
  test: RuleTest;
  /** the rule looks at these accounts instead of the block's own (the RCM line under rent) */
  accounts?: string[];
  /** the workbook leaves the vendor cell empty on this line (the RCM line under rent) */
  omitVendor?: boolean;
}

export interface ChecklistBlock {
  /** stable key; a rule's id is `<key>.<n>` */
  key: string;
  /** the head of expense or asset, as the checklist writes it (column A, shown on the block's first line) */
  head: string;
  /** the vendor (column B), or null where the head has none */
  vendor: string | null;
  /**
   * The account(s) in the chart of accounts the head is booked to. For the DSC rule the first is the
   * token asset account whose balance is read.
   */
  accounts: string[];
  /** how the ledger writes the payee, where more than one vendor shares the account; compared loosely */
  payees?: string[];
  /** the rules are only for these companies' books (by entity slug); a group view runs them all */
  onlyFor?: string[];
  /** the account is looked for in these companies' charts only (an uploaded checklist belongs to one company) */
  entityIds?: number[];
  /** the account is expected in the books even if the chart has none: a missing one is itself the finding */
  required?: boolean;
  /** false: used by the summary only, not a row of the grid */
  inGrid?: boolean;
  rules: ChecklistRule[];
}

/** A line of the one-line-per-head summary. */
export interface SummaryItem {
  head: string;
  checklist: string;
  /** the blocks whose results this line rolls up */
  blocks: string[];
}

// ---------------------------------------------------------------- the standard wordings

const BILL_ACCOUNTED = "1.Ensure bills accounted ";
const BANK_PAYMENT = "2.Bank payment made on __________";
const TDS_DEDUCTED = "3.TDS Deducted and accounted ";
const PROVISIONAL = "1.Ensure Provisional entry made and  bill accounted ";

const posting = (cadence: Cadence = "monthly", extra: { side?: PostingSide; dueDay?: number; every?: boolean } = {}): RuleTest => ({
  kind: "posting",
  cadence,
  ...extra,
});

const ledgerOnly = (reason: string): RuleTest => ({ kind: "manual", reason });

/** "1. bills accounted, 2. bank payment" - what most heads carry. */
const billAndPayment = (first = BILL_ACCOUNTED): ChecklistRule[] => [
  { text: first, test: posting() },
  { text: BANK_PAYMENT, test: { kind: "payment" } },
];

/** "1. bills accounted, 2. bank payment, 3. TDS" - fees, rent and the like. */
const billPaymentTds = (first = BILL_ACCOUNTED): ChecklistRule[] => [
  ...billAndPayment(first),
  { text: TDS_DEDUCTED, test: { kind: "tds" } },
];

// ---------------------------------------------------------------- the account names

const PROFESSIONAL_FEES = "Professional Fees";
const SALARIES = "Salaries and Employee Wages";
const PARTNER_BHUVANA = "R Bhuvana Current A/c";
const PARTNER_JAYANTH = "Jayanth Viswanathan Current A/c";
const RENT = "Rent Expense";
const RCM_INPUT = "Reverse Charge Tax Input but not due";
const BRANCH_RENT = "Branch Office Rent";
const MAINTENANCE = "Building  maintainance";
const ELECTRICITY = "Electricity Charges";
const ACCOUNTING_FEES = "Accounting Services Fees";
const INTERNET = "Internet expenses";
const TELEPHONE = "Telephone Expense";
const STAFF_WELFARE = "Staff Welfare";
const DUES = "Dues and Subscriptions";

const professional = (key: string, vendor: string, payees: string[]): ChecklistBlock => ({
  key,
  head: "Professional fees",
  vendor,
  accounts: [PROFESSIONAL_FEES],
  payees,
  rules: billPaymentTds(),
});

const salary = (key: string, vendor: string, payees: string[] = [vendor]): ChecklistBlock => ({
  key,
  head: "Salaries & Employees Wages",
  vendor,
  accounts: [SALARIES],
  payees,
  rules: billAndPayment(),
});

const investment = (key: string, vendor: string, account: string): ChecklistBlock => ({
  key,
  head: "Investments ",
  vendor,
  accounts: [account],
  rules: billAndPayment("1.Ensure bill accounted"),
});

const creditCard = (key: string, vendor: string, accounts: string[]): ChecklistBlock => ({
  key,
  head: "Credit card ",
  vendor,
  accounts,
  rules: [
    { text: "1.Ensure monthly credit card entries accounted", test: posting("monthly", { side: "credit" }) },
    { text: BANK_PAYMENT, test: { kind: "payment" } },
  ],
});

// ---------------------------------------------------------------- the detailed grid ("Sheet1")

export const CHECKLIST_BLOCKS: ChecklistBlock[] = [
  professional("pf-rekha", "Rekha", ["Rekha"]),
  professional("pf-gayathri", "Gayathri", ["Gayathri"]),
  professional("pf-vijay", "Vijay", ["Vijay"]),
  professional("pf-dharshan", "Dharshan", ["Dharshan"]),
  professional("pf-vasudharini", "Vasudharini", ["Vasudharini"]),
  professional("pf-meenakshi", "Meenakshi", ["Meenakshi"]),
  professional("pf-mohana", "Mohana Srinivasan", ["Mohana Srinivasan"]),
  professional("pf-perumal", "Venkateswara Perumal ", ["Venkateswara Perumal", "Venkatesawara Perumal"]),
  professional("pf-preetha", "Preetha Venkatesan", ["Preetha Venkatesan"]),
  professional("pf-raja", "Raja Krishnan", ["Raja Krishnan", "R Raja Krishnan", "Rajakrishnan"]),

  salary("sal-trainees", "All Trainees -RBJV & Associates", ["All Trainees - RBJV & Associates"]),
  salary("sal-lakshmi", "Lakshmi"),
  salary("sal-nitheesh", "Nitheesh B"),
  salary("sal-ekta", "Ekta Jain"),
  salary("sal-sailesh", "Sailesh "),
  salary("sal-ramesh", "Ramesh"),
  salary("sal-venkatesan", "Venkatesan"),
  salary("sal-harshini", "Harshini A"),
  salary("sal-surya", "Surya Ravi"),
  salary("sal-krithika", "Krithika Sekar"),
  salary("sal-vaitheeswaran", "Vaitheeswaran"),
  salary("sal-raveen", "Raveen"),
  salary("sal-ganikaa", "Ganikaa"),
  salary("sal-abhinaya", "Abhinaya"),
  salary("sal-riya", "Riya Upadhya", ["Riya Upadhya", "Rhea Akhilesh Upadhyay"]),
  salary("sal-guru", "Guru Gautham.", ["Guru Gautham"]),
  salary("sal-pratham", "Pratham Jain"),

  {
    key: "dr-bhuvana",
    head: "R Bhuvana Current A/c",
    vendor: "Bhuvana Raman",
    accounts: [PARTNER_BHUVANA],
    rules: billAndPayment(),
  },
  {
    key: "dr-jayanth",
    head: "Jayanth Viswanathan Current A/c",
    vendor: "Jayanth Viswanathan",
    accounts: [PARTNER_JAYANTH],
    rules: billAndPayment(),
  },

  {
    key: "rent-sangeetha",
    head: "Rent Expense",
    vendor: "Ms. Sangeetha A",
    accounts: [RENT],
    payees: ["Sangeetha A"],
    rules: [
      ...billPaymentTds(PROVISIONAL),
      {
        text: "4. RCM entry passed?",
        omitVendor: true,
        // the reverse-charge GST booked on the landlord's bill sits in this account, bill by bill
        accounts: [RCM_INPUT],
        test: posting("monthly"),
      },
    ],
  },
  {
    key: "rent-sethupathy",
    head: "Rent Expense",
    vendor: "Mr.Sethupathy S",
    accounts: [RENT],
    payees: ["Sethupathy S"],
    rules: billPaymentTds(PROVISIONAL),
  },
  {
    key: "branch-sangath",
    head: "Branch Office Rent",
    vendor: "Sangath Infrastructure Pvt Ltd",
    accounts: [BRANCH_RENT],
    payees: ["Sangath Infrastructure Pvt Ltd", "Sangath Infrastructures Pvt Ltd"],
    rules: [
      {
        text: "1.Ensure Provisional entry made every quarter and  bill accounted ",
        // "accounted first week of every quarter" (the one-line summary)
        test: posting("quarterly", { dueDay: 7 }),
      },
      { text: BANK_PAYMENT, test: { kind: "payment" } },
      { text: TDS_DEDUCTED, test: { kind: "tds" } },
    ],
  },
  {
    key: "bm-shreyas",
    head: "Building Maintenance",
    vendor: "Shreyas Chamiers Towers Owners Association",
    accounts: [MAINTENANCE],
    payees: ["Shreyas Chamiers Towers Owners Association"],
    rules: billPaymentTds(PROVISIONAL),
  },
  {
    key: "el-shreyas",
    head: "Electricity charges",
    vendor: "Shreyas Chamiers Towers Owners Association",
    accounts: [ELECTRICITY],
    payees: ["Shreyas Chamiers Towers Owners Association"],
    rules: billAndPayment(PROVISIONAL),
  },
  {
    key: "acct-urban",
    head: "Accounting Service Fees",
    vendor: "Urban Habitats Private Limited",
    accounts: [ACCOUNTING_FEES],
    payees: ["Urban Habitats Private Limited", "Urban Habitats"],
    rules: billPaymentTds(PROVISIONAL),
  },
  {
    key: "internet",
    head: "Internet exp ",
    vendor: null,
    accounts: [INTERNET],
    rules: billAndPayment("1.Ensure bill accounted"),
  },
  {
    key: "telephone",
    head: "Telephone exp ",
    vendor: null,
    accounts: [TELEPHONE],
    rules: billAndPayment("1.Ensure bill accounted"),
  },
  {
    key: "catering-layam",
    head: "Staff Welfare - Catering",
    vendor: "Layam Agro Foods OPC Private Limited",
    accounts: [STAFF_WELFARE],
    payees: ["Layam Agro Foods OPC Private Limited"],
    rules: billPaymentTds(PROVISIONAL),
  },
  {
    key: "carloan-smp",
    head: "Car Loan SMP",
    vendor: "ICICI bank Car Loan - SMP",
    accounts: ["Car loan- SMP"],
    rules: billAndPayment(PROVISIONAL),
  },
  {
    key: "carint-smp",
    head: "Interest on Car Loan SMP",
    vendor: "ICICI bank Car Loan - SMP",
    accounts: ["Interest on Car loan SMP"],
    rules: billAndPayment(PROVISIONAL),
  },
  {
    key: "carloan-mp",
    head: "Car Loan MP",
    vendor: "ICICI bank car Loan -MP",
    accounts: ["Car Loan - MP"],
    rules: billAndPayment(PROVISIONAL),
  },
  {
    key: "carint-mp",
    head: "Interest on Car Loan MP",
    vendor: "ICICI bank car Loan -MP",
    accounts: ["Interest on Car loan MP"],
    rules: billAndPayment(PROVISIONAL),
  },
  {
    key: "dues",
    head: "Dues & Subscriptions ",
    vendor: "Chatgpt , GROK ",
    accounts: [DUES],
    rules: [
      {
        text: "1.Ensure payment entry made through credit card every month ",
        // the vendor (ChatGPT, Grok) is not named in the ledger line - only the card is - so what is
        // tested is a monthly entry paid through a credit card; the vendor is read off the card statement
        test: { kind: "card_subscription" },
      },
    ],
  },
  {
    key: "dsc",
    head: "DSC Accounting",
    vendor: null,
    accounts: ["DSC Asset Token", "DSC Expenses"],
    rules: [
      { text: "Transfer of DSC Asset token to DSC expenses for the month of …......", test: { kind: "dsc_transfer" } },
    ],
  },
  {
    key: "dep",
    head: "Depreciation ",
    vendor: null,
    accounts: ["Depreciation Expense", "Depreciation"],
    required: true,
    rules: [
      { text: "Provision for Depreciation for fixed assets has been passed for month of …........", test: { kind: "depreciation" } },
    ],
  },
  {
    key: "gst",
    head: "GST Payable ",
    vendor: null,
    accounts: ["GST Payable"],
    required: true,
    rules: [
      { text: "1.Ensure Provisional entry passed every month ", test: { kind: "gst_provision" } },
      { text: "2.Bank payment to be made on or before 20th. Ensure Date Adheres to ", test: { kind: "gst_payment", dueDay: 20 } },
    ],
  },
  {
    key: "tdspay",
    head: "TDS Payable ",
    vendor: null,
    accounts: ["TDS Payable"],
    required: true,
    rules: [
      { text: "1.Ensure Provisional entry passed every month ", test: posting("monthly", { side: "credit" }) },
      { text: "2.Bank payment to be made on or before 7th. Ensure Date Adheres to ", test: { kind: "tds_remittance", dueDay: 7 } },
    ],
  },
  investment("inv-canara", "Canara Robecca", "Canara Robecco"),
  investment("inv-invesco", "Invesco", "Invesco"),
  investment("inv-mirae", "Mirae", "Mirae"),
  investment("inv-nippon-gold", "Nippon Gold", "Nippon GOld"),
  investment("inv-nippon-multi", "Nippon Multi Assets", "Nippon Multi Assets"),
  creditCard("cc-meenakshi", "ICIC Bank RBJV Meenakshi H", ["Credit Card - A Meenakshi XX0000"]),
  creditCard("cc-jayanth", "ICICI BANK-RBJV(JV)", ["Credit Card -Jayanth Viswanathan xx0998"]),
  creditCard("cc-rekha", "ICIC Bank RBJV Rekha -MC", ["Credit Card - Rekha G", "Credit Card - Rekha G xx7023"]),
  creditCard("cc-vijay", "ICIC Bank RBJV K K Vijay (Litigation)", ["Credit Card - K K Vijay", "Credit Card - K K Vijay xx8243"]),
  {
    key: "advtax",
    head: "Advance tax",
    vendor: null,
    accounts: ["Advance Tax"],
    required: true,
    rules: [
      { text: "1.Ensure Advance tax accounted quarterly", test: posting("advance_tax", { side: "debit" }) },
      // paid straight from the bank in the one entry; that the amount agrees to the tax computation needs the
      // computation, which is not in the ledger (the rule above says so on each pass)
      { text: BANK_PAYMENT, test: { kind: "payment" } },
    ],
  },

  // ---- lines the one-line summary asks for that the detailed grid has no block for
  {
    key: "staff-welfare",
    head: "Staff welfare",
    vendor: null,
    accounts: [STAFF_WELFARE, "Pooja expenses", "Petrol Expenses"],
    inGrid: false,
    rules: [
      { text: "Check whether groceries, pooja exp and petrol exp accounted", test: posting("monthly", { every: true }) },
      { text: "Check whether groceries, pooja exp and petrol exp paid", test: { kind: "payment" } },
    ],
  },
  {
    key: "computer",
    head: "Computer related exp ",
    vendor: null,
    accounts: ["Computer Maintanence", "Computer & Software Expenses", "Computer software & other related expenses", "Computer Spares"],
    inGrid: false,
    rules: [
      {
        text: "Check computer related exp accounted and within the budget ",
        test: ledgerOnly("Whether the spend is within budget needs the approved budget figure, not the ledger; compare on Budget vs Actual."),
      },
    ],
  },
  {
    key: "consultancy",
    head: "Consultancy charges ",
    vendor: null,
    accounts: ["Consultancy Charges"],
    inGrid: false,
    rules: [
      { text: "Ensure consultancy exp accounted and paid", test: { kind: "payment" } },
      { text: "Ensure TDS deducted on the consultancy exp", test: { kind: "tds" } },
    ],
  },
  {
    key: "incentive",
    head: "Performance Incentive",
    vendor: null,
    accounts: ["Performance Incentive"],
    inGrid: false,
    rules: [
      { text: "Check quarterly VPP accounted", test: posting("quarterly_after") },
      { text: "Check quarterly VPP paid", test: { kind: "payment" } },
      { text: "Check TDS deducted on the VPP", test: { kind: "tds" } },
    ],
  },
  {
    key: "invest-total",
    head: "Investments ",
    vendor: null,
    accounts: ["Canara Robecco", "Invesco", "Mirae", "Nippon GOld", "Nippon Multi Assets"],
    inGrid: false,
    rules: [
      { text: "Check whether Investement of 2L accounted monthly", test: { kind: "fixed_total", expected: 200000 } },
    ],
  },
  {
    key: "pt-akshayam",
    head: "Professional tax ",
    vendor: null,
    accounts: ["Professional Tax", "Professional Tax Payable"],
    onlyFor: ["akshayam"],
    required: true,
    inGrid: false,
    rules: [{ text: "Check monthly PT paid in Akshayam BO", test: posting("monthly") }],
  },
  {
    key: "pt-rbjv",
    head: "Professional tax ",
    vendor: null,
    accounts: ["Professional Tax", "Professional Tax Payable"],
    onlyFor: ["rbjv"],
    required: true,
    inGrid: false,
    rules: [{ text: "Check PT paid every half year in RBJV", test: posting("half_yearly") }],
  },
];

// ---------------------------------------------------------------- the one-line summary ("Sheet1 (2)")

const salaryKeys = CHECKLIST_BLOCKS.filter((b) => b.key.startsWith("sal-")).map((b) => b.key);

export const SUMMARY_ITEMS: SummaryItem[] = [
  { head: "Professional fee - Rekha", checklist: "Ensure every month bill accounted TDS deducted and paid ", blocks: ["pf-rekha"] },
  { head: "Professional fee - Gayathri", checklist: "Ensure every month bill accounted TDS deducted and paid ", blocks: ["pf-gayathri"] },
  { head: "Professional fee - Vasudharini", checklist: "Ensure every month bill accounted TDS deducted and paid ", blocks: ["pf-vasudharini"] },
  { head: "Professional fee - Meenakshi", checklist: "Ensure every month bill accounted TDS deducted and paid ", blocks: ["pf-meenakshi"] },
  { head: "Professional fee - Vijay", checklist: "Ensure every month bill accounted TDS deducted and paid ", blocks: ["pf-vijay"] },
  { head: "Professional fee - Venkatesawara Perumal", checklist: "Ensure every month bill accounted TDS deducted and paid ", blocks: ["pf-perumal"] },
  { head: "Professional fee - Preetha Venkatesan", checklist: "Ensure every month bill accounted TDS deducted and paid ", blocks: ["pf-preetha"] },
  { head: "Drawings -Bhuvana Raman", checklist: "Ensure partners Drawings accounted", blocks: ["dr-bhuvana"] },
  { head: "Drawings -Jayanth Viswanathan", checklist: "Ensure partners Drawings accounted", blocks: ["dr-jayanth"] },
  { head: "Salaries & Employees Wages ", checklist: "Ensure Staff Salaries and Stipend accounted and paid ", blocks: salaryKeys },
  { head: "Rent - Sangeetha A", checklist: "Ensure rent raised every month ,RCM accounted and TDS deducted and paid ", blocks: ["rent-sangeetha"] },
  { head: "Rent -Sethupathy S", checklist: "Ensure rent raised every month ,RCM accounted and TDS deducted and paid ", blocks: ["rent-sethupathy"] },
  { head: "Branch Rent- Sangath Infrastructure", checklist: "Ensure Branch rent accounted first week of every quarterly and TDS deducted and paid ", blocks: ["branch-sangath"] },
  { head: "Shreyas Chamiers Towers - Maintenance ", checklist: "Ensure maintenance bill accounted and TDS deducted ", blocks: ["bm-shreyas"] },
  { head: "Shreyas Chamiers Towers - Electricity", checklist: "Ensure Electricity bill accounted", blocks: ["el-shreyas"] },
  { head: "Accounting Service Fees-UNMAZE", checklist: "Ensure Accounting service fees accounted every month and TDS deducted and paid ", blocks: ["acct-urban"] },
  { head: "Internet exp - ACT, Hathway", checklist: "Ensure internet exp paid every month ", blocks: ["internet"] },
  { head: "Telephone exp - Vodafone", checklist: "Ensure Telephone exp paid and accounted every month ", blocks: ["telephone"] },
  { head: "Catering exp ", checklist: "Ensure Food bill accounted every month and TDS deducted and paid ", blocks: ["catering-layam"] },
  { head: "Staff welfare", checklist: "Check whether groceries, pooja exp and petrol exp accounted and paid", blocks: ["staff-welfare"] },
  { head: "Computer related exp ", checklist: "Check computer related exp accounted and within the budget ", blocks: ["computer"] },
  { head: "Car loan - SMP AND MP", checklist: "Ensure Car loan and interest accounted every month for SMP and MP", blocks: ["carloan-smp", "carint-smp", "carloan-mp", "carint-mp"] },
  { head: "DSC Accounting ", checklist: "Ensure DSC Accounting JV passed ", blocks: ["dsc"] },
  { head: "Consultancy charges ", checklist: "Ensure consultancy exp accounted and TDS deducted and paid  for the same ", blocks: ["consultancy"] },
  { head: "Dues & subscriptions", checklist: "Check monthly subscription of Chat gpt and GROX accounted in credit card", blocks: ["dues"] },
  { head: "Performance Incentive", checklist: "Check quarterly VPP accounted , TDS deducted and paid ", blocks: ["incentive"] },
  { head: "Investments ", checklist: "Check whether Investement of 2L accounted monthly", blocks: ["invest-total"] },
  { head: "Credit card -Meenakshi", checklist: "Ensure credit card monthly  entries passed and paid for the same ", blocks: ["cc-meenakshi"] },
  { head: "Credit card - Rekha", checklist: "Ensure credit card monthly  entries passed and paid for the same ", blocks: ["cc-rekha"] },
  { head: "Credit Card - Jayanth Viswanathan", checklist: "Ensure credit card monthly  entries passed and paid for the same ", blocks: ["cc-jayanth"] },
  { head: "Credit card - KK vijay ", checklist: "Ensure credit card monthly  entries passed and paid for the same ", blocks: ["cc-vijay"] },
  { head: "Depreciation ", checklist: "Check Provision for Depreciation monthly entry passed ", blocks: ["dep"] },
  { head: "GST payable ", checklist: "Check monthly GST Payable entries passed ", blocks: ["gst"] },
  { head: "TDS Payable ", checklist: "Check monthly TDS accounted and paid before the due date ", blocks: ["tdspay"] },
  { head: "Adavnce tax ", checklist: "Check Advance tax computed quarterly ,paid and accounted", blocks: ["advtax"] },
  { head: "Professional tax ", checklist: "Check monthly PT paid in Akshayam BO and Every half year in RBJV ", blocks: ["pt-akshayam", "pt-rbjv"] },
];

/** The heads listed at the foot of the grid with no rule written against them (as the workbook lists them). */
export const UNRULED_HEADS: string[] = [
  "Professional tax",
  "    Bad Debt",
  "    Books and Periodicals",
  "    Business Promotion",
  "    Chamiers Office Interior Work",
  "    Cleaning & Maintenance",
  "    Client Related expenses",
  "    Computer & Software Expenses",
  "    Computer Maintanence",
  "    Conveyance",
  "    Donation",
  "    Dues and Subscriptions",
  "    Equipment rental",
  "    Exchange Gain or Loss",
  "    Insurance Expense",
  "    Interest on TDS",
  "    Internet expenses",
  "    MCA expenses to be absorbed",
  "    Notarisation , stamp & Stamp Paper",
  "    Office & Administrative Expenses",
  "    Other Expenses",
  "    Petrol Expenses",
  "    Pooja expenses",
  "    Postage and Delivery",
  "    Printing and Stationery",
  "    Purchase Discounts",
  "    rounding off",
  "    Software renewal - AI Chatgpt",
  "    Software renewal - AI GROK",
  "    Software renewal - Comply relax",
  "    Software renewal -Others",
  "    Software renewal-Jamku",
  "    Staff Welfare - Catering",
  "    Staff Welfare-Others",
  "    Travel Expense",
];

/** The workbook's own header cells. */
export const GRID_HEADERS = ["Expense/Asset head list ", "Vendors ", "Rules "] as const;
export const SUMMARY_HEADERS = ["Expense/Asset head list ", "Checklist "] as const;

export const RULE_STATUS_LABEL: Record<RuleStatus, string> = {
  pass: "Passed",
  exception: "Exception",
  manual: "Manual check",
  na: "Not applicable",
  pending: "Not yet due",
};
