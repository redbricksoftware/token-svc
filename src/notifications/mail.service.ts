export interface SendMailParams {
  to: string;
  subject: string;
  body: string;
}

export abstract class MailService {
  abstract send(params: SendMailParams): Promise<void>;
}
