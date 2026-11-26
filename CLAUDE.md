# Tensorbase JS SDK: rules for agents

Public repo. `@tensorbase/sdk` on npm. TypeScript, no runtime dependencies, Node 20+.

- The API shape comes from tensorbase-backend `api/openapi.yaml`; follow it, never invent fields.
- Default API URL is `https://gateway.tensorbase.ai`; `TB_API_URL` overrides it.
- Public repo: never commit server addresses, infrastructure provider names, keys or internal docs.
