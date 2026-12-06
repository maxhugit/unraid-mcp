FROM node:22-alpine AS dependencies
WORKDIR /deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

FROM lemanjo/unraid-mcp@sha256:93c7f8c5d688d52d1912011fb509e48023080fdcf93fec0b7d606c526bfa2325

USER 0
COPY docker-scope-patch.cjs /app/docker-scope-patch.cjs
COPY compose-tools.js /app/dist/compose-tools.js
COPY ovh-dns-client.js ovh-dns-tools.js /app/dist/
COPY --from=dependencies /deps/node_modules/zod /app/node_modules/zod
RUN ["/nodejs/bin/node", "-e", "require('node:fs').mkdirSync('/run/secrets', {recursive:true, mode:0o755})"]
RUN ["/nodejs/bin/node", "/app/docker-scope-patch.cjs"]
RUN ["/nodejs/bin/node", "--input-type=module", "-e", "import {registerOvhDnsTools} from './dist/ovh-dns-tools.js'; let count=0; registerOvhDnsTools({registerTool(){count++;}},{env:{OVH_DNS_ENABLED:'true'}}); if(count!==6) process.exit(1)"]
USER 65532:65532
