import { Injectable, Logger } from '@nestjs/common';

/**
 * Was nach einem abgeschickten Erfassungsbogen einer Registrierung geschieht (Instanz anlegen, Freigabe
 * anfordern), steht im Registrierungsmodul — das seinerseits Instanzen und Abos braucht. Der Intake-Dienst
 * kann es nicht importieren, ohne einen Modulzyklus zu bauen; deshalb meldet sich der Registrierungsdienst
 * hier an, und `IntakeService` ruft nur diese Einhängestelle.
 *
 * Scheitert die Folgearbeit, steht der Bogen trotzdem (er ist gespeichert und der Zugang eingelöst); der
 * Fehler gehört ins Log, nicht in die Antwort an die Absenderin.
 */
@Injectable()
export class IntakeCompletionHook {
  private readonly logger = new Logger(IntakeCompletionHook.name);
  private handler: ((subscriptionId: string) => Promise<void>) | null = null;

  register(handler: (subscriptionId: string) => Promise<void>): void {
    this.handler = handler;
  }

  async run(subscriptionId: string): Promise<void> {
    if (this.handler === null) {
      this.logger.error(`Erfassungsbogen zu Abo ${subscriptionId} abgeschickt, aber kein Registrierungsdienst angemeldet.`);
      return;
    }
    try {
      await this.handler(subscriptionId);
    } catch (error) {
      this.logger.error(
        `Folgearbeit nach dem Erfassungsbogen (Abo ${subscriptionId}) scheiterte: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
