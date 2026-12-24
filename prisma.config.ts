import { defineConfig, env } from "prisma/config";

// Las migraciones van por la conexión directa de Neon: a través del pooler,
// el candado de Prisma queda tomado y bloquea los deploys siguientes (P1002).
const directUrl = env("DATABASE_URL").replace("-pooler.", ".");

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  engine: "classic",
  datasource: {
    url: directUrl,
  },
});
