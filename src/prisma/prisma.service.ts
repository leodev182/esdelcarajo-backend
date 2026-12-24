import {
  Injectable,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';

// P1001: no se pudo alcanzar la DB, P1002: timeout al conectar,
// P1017: el servidor cerró la conexión
const CONNECTION_ERROR_CODES = ['P1001', 'P1002', 'P1017'];
const RETRY_DELAY_MS = 500;

const READ_OPERATIONS = [
  'findUnique',
  'findUniqueOrThrow',
  'findFirst',
  'findFirstOrThrow',
  'findMany',
  'count',
  'aggregate',
  'groupBy',
];

const isConnectionError = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientInitializationError ||
  (error instanceof Prisma.PrismaClientKnownRequestError &&
    CONNECTION_ERROR_CODES.includes(error.code));

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  constructor() {
    super();

    const logger = new Logger(PrismaService.name);

    // Neon se suspende por inactividad y la primera conexión puede fallar.
    // Solo se reintentan lecturas: repetir una escritura podría duplicarla.
    return this.$extends({
      query: {
        $allModels: {
          async $allOperations({ model, operation, args, query }) {
            try {
              return await query(args);
            } catch (error) {
              if (
                !READ_OPERATIONS.includes(operation) ||
                !isConnectionError(error)
              ) {
                throw error;
              }

              logger.warn(
                `DB inalcanzable en ${model}.${operation}, reintentando...`,
              );
              await new Promise((resolve) =>
                setTimeout(resolve, RETRY_DELAY_MS),
              );
              return query(args);
            }
          },
        },
      },
    }) as this;
  }

  async onModuleInit() {
    await this.$connect();
    console.log('✅ Conectado a la base de datos');
  }

  async onModuleDestroy() {
    await this.$disconnect();
    console.log('❌ Desconectado de la base de datos');
  }
}
