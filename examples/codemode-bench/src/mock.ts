import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

// Long descriptions and notes make the cost of round-tripping results through the model visible

function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS =
  "durable shipment priority warehouse invoice pallet carrier inbound outbound fragile express standard customs tracking batch quality inspection packaging manifest routing dispatch restock backorder supplier contract warranty".split(
    " "
  );
const NAMES = [
  "Acme Corp",
  "Globex",
  "Initech",
  "Umbrella",
  "Hooli",
  "Vandelay",
  "Stark Industries",
  "Wayne Enterprises",
  "Wonka",
  "Tyrell",
  "Cyberdyne",
  "Soylent"
];
const REGIONS = ["EU", "US", "APAC"] as const;
const TIERS = ["gold", "silver", "bronze"] as const;
const ORDER_STATUS = ["pending", "shipped", "delivered", "cancelled"] as const;
const PRIORITIES = ["low", "normal", "high"] as const;

const round2 = (n: number) => Math.round(n * 100) / 100;

// Seed 7: 5 gold customers (20 orders), 4 EU, 2 of 5 gold need an email.
export function makeData(seed = 7) {
  const r = rng(seed);
  const int = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
  const pick = <T>(a: readonly T[]): T => a[Math.floor(r() * a.length)];
  const filler = (n: number) =>
    Array.from({ length: n }, () => pick(WORDS)).join(" ");

  const products = Array.from({ length: 10 }, (_, i) => ({
    sku: `P-${100 + i}`,
    name: `${pick(WORDS)} ${pick(WORDS)} kit`,
    price: round2(5 + r() * 195),
    stock: int(0, 40),
    warehouse: pick(["AMS", "DFW", "SIN"]),
    description: filler(40)
  }));

  const customers = NAMES.map((name, i) => ({
    id: `C-${String(i + 1).padStart(3, "0")}`,
    name,
    email: `ops@${name.toLowerCase().replace(/[^a-z]/g, "")}.example`,
    region: pick(REGIONS),
    tier: pick(TIERS),
    since: `20${int(15, 25)}-0${int(1, 9)}-1${int(0, 9)}`
  }));

  let orderSeq = 1000;
  const orders = customers.flatMap((c) =>
    Array.from({ length: int(3, 6) }, () => {
      const items = Array.from({ length: int(2, 5) }, () => {
        const p = pick(products);
        return {
          sku: p.sku,
          qty: int(1, 9),
          unit_price: p.price,
          description: p.description
        };
      });
      return {
        id: `O-${++orderSeq}`,
        customer_id: c.id,
        status: pick(ORDER_STATUS),
        created: `2026-${String(int(1, 10)).padStart(2, "0")}-${String(int(1, 28)).padStart(2, "0")}`,
        total: round2(items.reduce((s, it) => s + it.qty * it.unit_price, 0)),
        items,
        shipping_address: `${int(1, 999)} ${pick(WORDS)} street, ${c.region}`,
        notes: filler(30)
      };
    })
  );

  let ticketSeq = 500;
  const tickets = customers.flatMap((c) =>
    Array.from({ length: int(0, 3) }, () => ({
      id: `T-${++ticketSeq}`,
      customer_id: c.id,
      subject: `${pick(WORDS)} ${pick(WORDS)} issue`,
      status: pick(["open", "closed"] as const),
      priority: pick(PRIORITIES),
      opened: `2026-${String(int(1, 10)).padStart(2, "0")}-${String(int(1, 28)).padStart(2, "0")}`
    }))
  );

  return { products, customers, orders, tickets };
}

export type Data = ReturnType<typeof makeData>;

export interface State {
  calls: string[];
  emails: { to: string; subject: string; body: string }[];
  createdTickets: { customer_id: string; subject: string; priority: string }[];
}

export function createMockServer(
  opts: { outputSchemas?: boolean; latencyMs?: number } = {},
  data: Data = makeData()
) {
  const state: State = { calls: [], emails: [], createdTickets: [] };
  const server = new McpServer({ name: "support-ops", version: "1.0.0" });

  // All variants return identical results; only the declared outputSchema differs
  const ok = (value: Record<string, unknown>) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: value
  });
  const fail = (text: string) => ({
    content: [{ type: "text" as const, text }],
    isError: true
  });
  // Real MCP tools sit behind a network hop; latencyMs stands in for it
  const counted =
    <A, R>(name: string, fn: (args: A) => R) =>
    async (args: A) => {
      state.calls.push(name);
      if (opts.latencyMs) await scheduler.wait(opts.latencyMs);
      return fn(args);
    };

  const customerSummary = {
    id: z.string(),
    name: z.string(),
    region: z.enum(REGIONS),
    tier: z.enum(TIERS)
  };
  const orderSummary = {
    id: z.string(),
    status: z.enum(ORDER_STATUS),
    total: z.number(),
    created: z.string()
  };
  const ticket = {
    id: z.string(),
    customer_id: z.string(),
    subject: z.string(),
    status: z.enum(["open", "closed"]),
    priority: z.enum(PRIORITIES),
    opened: z.string()
  };
  const out = <S extends z.ZodRawShape>(shape: S) =>
    opts.outputSchemas ? { outputSchema: shape } : {};

  server.registerTool(
    "list_customers",
    {
      description: "List customers, optionally filtered by region and tier.",
      inputSchema: {
        region: z.enum(REGIONS).optional(),
        tier: z.enum(TIERS).optional()
      },
      ...out({ customers: z.array(z.object(customerSummary)) })
    },
    counted("list_customers", ({ region, tier }) =>
      ok({
        customers: data.customers
          .filter(
            (c) =>
              (!region || c.region === region) && (!tier || c.tier === tier)
          )
          .map(({ id, name, region, tier }) => ({ id, name, region, tier }))
      })
    )
  );

  server.registerTool(
    "get_customer",
    {
      description: "Get full details for one customer, including email.",
      inputSchema: { id: z.string().describe("Customer id, e.g. C-001") },
      ...out({ ...customerSummary, email: z.string(), since: z.string() })
    },
    counted("get_customer", ({ id }) => {
      const c = data.customers.find((x) => x.id === id);
      return c ? ok(c) : fail(`Customer ${id} not found`);
    })
  );

  server.registerTool(
    "list_orders",
    {
      description:
        "List a customer's orders (summary only: id, status, total, created).",
      inputSchema: {
        customer_id: z.string(),
        status: z.enum(ORDER_STATUS).optional()
      },
      ...out({ orders: z.array(z.object(orderSummary)) })
    },
    counted("list_orders", ({ customer_id, status }) =>
      ok({
        orders: data.orders
          .filter(
            (o) =>
              o.customer_id === customer_id && (!status || o.status === status)
          )
          .map(({ id, status, total, created }) => ({
            id,
            status,
            total,
            created
          }))
      })
    )
  );

  server.registerTool(
    "get_order",
    {
      description:
        "Get one order with its line items, shipping address and notes.",
      inputSchema: { id: z.string().describe("Order id, e.g. O-1001") },
      ...out({
        ...orderSummary,
        customer_id: z.string(),
        items: z.array(
          z.object({
            sku: z.string(),
            qty: z.number(),
            unit_price: z.number(),
            description: z.string()
          })
        ),
        shipping_address: z.string(),
        notes: z.string()
      })
    },
    counted("get_order", ({ id }) => {
      const o = data.orders.find((x) => x.id === id);
      return o ? ok(o) : fail(`Order ${id} not found`);
    })
  );

  server.registerTool(
    "get_product",
    {
      description: "Get a product by SKU: name, price, stock and warehouse.",
      inputSchema: { sku: z.string() },
      ...out({
        sku: z.string(),
        name: z.string(),
        price: z.number(),
        stock: z.number(),
        warehouse: z.string(),
        description: z.string()
      })
    },
    counted("get_product", ({ sku }) => {
      const p = data.products.find((x) => x.sku === sku);
      return p ? ok(p) : fail(`Product ${sku} not found`);
    })
  );

  server.registerTool(
    "list_tickets",
    {
      description: "List a customer's support tickets.",
      inputSchema: {
        customer_id: z.string(),
        status: z.enum(["open", "closed"]).optional()
      },
      ...out({ tickets: z.array(z.object(ticket)) })
    },
    counted("list_tickets", ({ customer_id, status }) =>
      ok({
        tickets: data.tickets.filter(
          (t) =>
            t.customer_id === customer_id && (!status || t.status === status)
        )
      })
    )
  );

  server.registerTool(
    "create_ticket",
    {
      description: "Open a new support ticket for a customer.",
      inputSchema: {
        customer_id: z.string(),
        subject: z.string(),
        priority: z.enum(PRIORITIES)
      },
      ...out({ id: z.string() })
    },
    counted("create_ticket", (t) => {
      state.createdTickets.push(t);
      return ok({ id: `T-NEW-${state.createdTickets.length}` });
    })
  );

  server.registerTool(
    "send_email",
    {
      description: "Send an email to a customer.",
      inputSchema: { to: z.string(), subject: z.string(), body: z.string() },
      ...out({ ok: z.boolean() })
    },
    counted("send_email", (e) => {
      state.emails.push(e);
      return ok({ ok: true });
    })
  );

  return { server, state, data };
}

export interface Task {
  id: string;
  prompt: string;
  expected(d: Data): string;
  check(answer: string | undefined, d: Data, s: State): boolean;
}

const num = (a: string | undefined) =>
  a === undefined ? NaN : Number(a.replace(/[$,\s]/g, ""));

function euShippedTotal(d: Data) {
  const eu = new Set(
    d.customers.filter((c) => c.region === "EU").map((c) => c.id)
  );
  return round2(
    d.orders
      .filter((o) => o.status === "shipped" && eu.has(o.customer_id))
      .reduce((s, o) => s + o.total, 0)
  );
}

function topSkus(d: Data) {
  const gold = new Set(
    d.customers.filter((c) => c.tier === "gold").map((c) => c.id)
  );
  const qty = new Map<string, number>();
  for (const o of d.orders)
    if (gold.has(o.customer_id) && o.status !== "cancelled")
      for (const it of o.items)
        qty.set(it.sku, (qty.get(it.sku) ?? 0) + it.qty);
  const max = Math.max(...qty.values());
  return [...qty].filter(([, q]) => q === max).map(([sku]) => sku);
}

function priorityEmails(d: Data) {
  const gold = d.customers.filter((c) => c.tier === "gold");
  return gold
    .filter((c) =>
      d.tickets.some(
        (t) =>
          t.customer_id === c.id && t.status === "open" && t.priority === "high"
      )
    )
    .map((c) => c.email)
    .sort();
}

export const TASKS: Task[] = [
  {
    // Single call: Code Mode has nothing to batch here
    id: "lookup",
    prompt:
      "What is the email address of customer C-007? End with 'Answer: <email>'.",
    expected: (d) => d.customers[6].email,
    check: (a, d) => a?.toLowerCase().includes(d.customers[6].email) ?? false
  },
  {
    id: "eu-shipped",
    prompt:
      "What is the total value of all shipped orders placed by customers in the EU region? End with 'Answer: <amount rounded to 2 decimals>'.",
    expected: (d) => String(euShippedTotal(d)),
    check: (a, d) => Math.abs(num(a) - euShippedTotal(d)) < 0.011
  },
  {
    // About 20 get_order calls with large payloads
    id: "top-sku",
    prompt:
      "Across all non-cancelled orders of gold-tier customers, which product SKU has the highest total quantity ordered? End with 'Answer: <sku>'.",
    expected: (d) => topSkus(d).join(" | "),
    check: (a, d) => topSkus(d).some((sku) => a?.includes(sku))
  },
  {
    // Checks the emails actually sent, not just the reply
    id: "priority-emails",
    prompt:
      "For every gold-tier customer who has at least one open ticket with high priority, send them an email with the subject 'Priority follow-up' and a one-line body. Send exactly one email per such customer. End with 'Answer: <number of emails sent>'.",
    expected: (d) =>
      `${priorityEmails(d).length} (${priorityEmails(d).join(", ")})`,
    check: (a, d, s) => {
      const want = priorityEmails(d);
      const sent = s.emails.map((e) => e.to.toLowerCase()).sort();
      return (
        num(a) === want.length &&
        JSON.stringify(sent) === JSON.stringify(want) &&
        s.emails.every((e) => e.subject === "Priority follow-up")
      );
    }
  }
];
