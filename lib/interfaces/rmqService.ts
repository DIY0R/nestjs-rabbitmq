export interface IResult {
  content: any;
  headers: Record<string, any>;
  /** How the library settles the message when the handler was not called. */
  settle?: 'ack' | 'nack';
}
