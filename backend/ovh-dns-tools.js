import * as z from "zod/v4";
import { OvhDnsClient, publicError } from "./ovh-dns-client.js";

const RECORD_TYPES = ["A", "AAAA", "CAA", "CNAME", "DKIM", "DMARC", "DNAME",
  "HTTPS", "LOC", "MX", "NAPTR", "NS", "PTR", "RP", "SPF", "SRV", "SSHFP",
  "SVCB", "TLSA", "TXT"];
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const subDomain = z.string().max(253).regex(/^[a-zA-Z0-9_.*-]*$/)
  .describe("Relative subdomain in hugotlab.fr; use an empty string for the zone apex.");
const target = z.string().min(1).max(65535);
const ttl = z.number().int().min(0).max(2147483647);

function result(data) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    structuredContent: data };
}

export function registerOvhDnsTools(server, { env = process.env, ...dependencies } = {}) {
  if (env.OVH_DNS_ENABLED !== "true") return;
  const client = new OvhDnsClient({
    clientId: env.OVH_CLIENT_ID,
    secretFile: env.OVH_CLIENT_SECRET_FILE ?? "/run/secrets/ovh_client_secret",
    allowWrites: env.OVH_DNS_ALLOW_WRITES === "true", ...dependencies,
  });

  function register(name, title, description, inputSchema, readOnly, operation, idempotent = readOnly) {
    server.registerTool(name, { title, description, inputSchema,
      annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly,
        idempotentHint: idempotent, openWorldHint: true } }, async args => {
      try {
        // Enforce schemas at this boundary, including callers bypassing SDK validation.
        return result(await operation(inputSchema.parse(args)));
      } catch (error) {
        const message = error instanceof z.ZodError ? "Invalid DNS tool parameters." : publicError(error);
        return { content: [{ type: "text", text: message }], isError: true };
      }
    });
  }

  register("ovh_dns_list_records", "List hugotlab.fr DNS records",
    "Read a bounded page of DNS records from hugotlab.fr. Optional filters use OVH matching semantics. Does not change DNS.",
    z.object({ fieldType: z.enum(RECORD_TYPES).optional(), subDomain: subDomain.optional(),
      offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0),
      limit: z.number().int().min(1).max(100).default(50) }).strict(),
    true, args => client.listRecords(args));

  register("ovh_dns_get_record", "Read one hugotlab.fr DNS record",
    "Read one DNS record by ID in hugotlab.fr. Does not change DNS.",
    z.object({ id }).strict(), true, args => client.getRecord(args.id));

  register("ovh_dns_create_record", "Create a hugotlab.fr DNS record",
    "Create a DNS record in hugotlab.fr. Requires server-side writes to be enabled. Does not refresh the zone; changes remain pending until ovh_dns_refresh.",
    z.object({ fieldType: z.enum(RECORD_TYPES), subDomain, target, ttl: ttl.optional() }).strict(),
    false, args => client.createRecord(args));

  register("ovh_dns_edit_record", "Edit a hugotlab.fr DNS record",
    "Edit the specified fields of one DNS record in hugotlab.fr. Requires server-side writes to be enabled. Does not refresh the zone.",
    z.object({ id, subDomain: subDomain.optional(), target: target.optional(), ttl: ttl.optional() })
      .strict().refine(value => value.subDomain !== undefined || value.target !== undefined || value.ttl !== undefined),
    false, args => client.editRecord(args));

  register("ovh_dns_delete_record", "Delete a hugotlab.fr DNS record",
    "Delete one DNS record in hugotlab.fr. Requires server-side writes to be enabled. Does not refresh the zone.",
    z.object({ id }).strict(), false, args => client.deleteRecord(args.id));

  register("ovh_dns_refresh", "Apply pending hugotlab.fr DNS changes",
    "Apply ALL pending record changes in hugotlab.fr, including changes made outside this tool. Requires server-side writes to be enabled. Use only when publication is explicitly requested.",
    z.object({}).strict(), false, () => client.refresh());
}
