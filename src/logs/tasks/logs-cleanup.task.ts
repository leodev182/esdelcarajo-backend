import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { LogsService } from '../logs.service';

const BATCH_SIZE = 1000;
const MAX_BATCHES = 12;

@Injectable()
export class LogsCleanupTask {
  private readonly logger = new Logger(LogsCleanupTask.name);

  constructor(private readonly logsService: LogsService) {}

  /**
   * Limpieza dos veces al día en batches de 1000.
   * Corre justo después de los crons del BCV (5:00 y 15:00 VET) para aprovechar
   * que Neon ya está despierto y no gastar horas de cómputo del plan Free.
   */
  @Cron('2 5,15 * * *', {
    timeZone: 'America/Caracas',
    name: 'logs-cleanup',
  })
  async cleanupExpiredLogs() {
    this.logger.log('Iniciando limpieza de logs expirados...');

    try {
      let total = 0;

      for (let batch = 0; batch < MAX_BATCHES; batch++) {
        const { count } = await this.logsService.deleteExpiredLogs();
        total += count;
        if (count < BATCH_SIZE) break;
      }

      if (total > 0) {
        this.logger.log(`Limpieza completada: ${total} logs eliminados`);
      }
    } catch (error) {
      this.logger.error('Error en limpieza de logs:', error);
    }
  }
}
