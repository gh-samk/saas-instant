import { HttpStatus } from '@nestjs/common';
import { BusinessError } from '../common/errors/business-error';

/** Es gibt keine solche Systemmail im Protokoll. */
export class MailNotFoundError extends BusinessError {
  constructor() {
    super('mail_not_found', 'Diese Mail gibt es nicht im Protokoll.', HttpStatus.NOT_FOUND);
  }
}
