import { Inject, Injectable, LoggerService, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import {
  IRMQExtendedOptions,
  INotifyReply,
  IPublishOptions,
  IResult,
  IRmqMiddleware,
  ISerDes,
  ReverseFunction,
  TypeChannel,
  TypeQueue,
  TypeRmqInterceptor,
  TypeRmqMiddleware,
  IRMQOptions,
  IModuleBroker,
  CallbackFunctionVariadic,
  IConsumeFunction,
  IMetaTagsMap,
  MetaTagEndpoint,
} from './interfaces';
import {
  DEFAULT_TIMEOUT,
  INDICATE_REPLY_QUEUE,
  INITIALIZATION_STEP_DELAY,
  INTERCEPTORS,
  MIDDLEWARES,
  MODULE_TOKEN,
  NACKED,
  NON_ROUTE,
  RMQ_BROKER_OPTIONS,
  RMQ_MESSAGE_META_TAG,
  SERDES,
  TIMEOUT_ERROR,
  NON_DECLARED_ROUTE,
  NOT_OBJECT_MESSAGE,
  RMQ_OPTIONS,
} from './constants';
import { ConsumeMessage, Message, Replies, Channel, Options } from 'amqplib';
import { MetaTagsScannerService, RMQError, RmqErrorService, toRegex } from './common';
import { RmqNestjsConnectService } from './rmq-connect.service';
import { getUniqId } from './common/get-uniqId';
import { EventEmitter } from 'stream';
import { RQMColorLogger } from './common/logger';
import { ModuleRef } from '@nestjs/core';
import { plainToInstance } from 'class-transformer';
import { validate, ValidationError } from 'class-validator';

@Injectable()
export class RmqService implements OnModuleInit, OnModuleDestroy {
  private sendResponseEmitter: EventEmitter = new EventEmitter();
  private extendedOptions: IRMQExtendedOptions = null;
  private rmqMessageTags: IMetaTagsMap = null;
  private replyToQueue: Replies.AssertQueue = null;
  private exchange: Replies.AssertExchange = null;
  private isInitialized: boolean = false;
  private connected = false;
  private logger: LoggerService;
  constructor(
    private readonly moduleRef: ModuleRef,
    private readonly rmqNestjsConnectService: RmqNestjsConnectService,
    private readonly metaTagsScannerService: MetaTagsScannerService,
    private readonly rmqErrorService: RmqErrorService,
    @Inject(RMQ_OPTIONS)
    private readonly RMQOptions: IRMQOptions,
    @Inject(RMQ_BROKER_OPTIONS) private readonly options: IModuleBroker,
    @Inject(SERDES) private readonly serDes: ISerDes,
    @Inject(INTERCEPTORS) private readonly interceptors: TypeRmqInterceptor[],
    @Inject(MIDDLEWARES) private readonly middlewares: TypeRmqMiddleware[],
    @Inject(MODULE_TOKEN) private readonly moduleToken: string,
  ) {
    this.extendedOptions = RMQOptions.extendedOptions ?? {};
    this.logger = RMQOptions.extendedOptions?.appOptions?.logger
      ? RMQOptions.extendedOptions.appOptions?.logger
      : new RQMColorLogger(this.extendedOptions.appOptions?.logMessages);
  }

  async onModuleInit() {
    await this.init();
    this.isInitialized = true;
  }

  public healthCheck() {
    return this.rmqNestjsConnectService.isConnected;
  }

  private async init() {
    if (this.options?.queue) this.scanMetaTags();
    await this.rmqNestjsConnectService.addSetup(() => this.setUpTopology());
  }

  private async setUpTopology() {
    this.exchange = await this.rmqNestjsConnectService.assertExchange(this.options.exchange);
    if (this.options?.replyTo) await this.assertReplyQueue();
    if (this.options?.queue) await this.bindQueueExchange();
  }

  public async send<IMessage, IReply>(
    topic: string,
    message: IMessage,
    options?: IPublishOptions,
  ): Promise<IReply> {
    if (!this.replyToQueue) throw Error(INDICATE_REPLY_QUEUE);
    await this.initializationCheck();
    await this.rmqNestjsConnectService.waitForRecovery();
    const correlationId = getUniqId();
    const timeout = options?.timeout ?? this.options.messageTimeout ?? DEFAULT_TIMEOUT;
    return new Promise<IReply>(async (resolve, reject) => {
      const timerId = setTimeout(() => {
        reject(new RMQError(TIMEOUT_ERROR));
      }, timeout);
      this.sendResponseEmitter.once(correlationId, (msg: Message) => {
        clearTimeout(timerId);
        if (msg.properties?.headers?.['-x-error']) {
          return reject(this.rmqErrorService.errorHandler(msg));
        }
        const content = msg.content;
        if (content.toString()) resolve(this.serDes.deserialize(content));
      });
      const confirmationFunction = (err: any, ok: Replies.Empty) => {
        if (err) {
          clearTimeout(timerId);
          reject(new RMQError(NACKED));
        }
      };
      try {
        await this.rmqNestjsConnectService.publish(
          {
            exchange: this.options.exchange.exchange,
            routingKey: topic,
            content: this.serDes.serialize(message),
            options: {
              replyTo: this.replyToQueue.queue,
              appId: this.options.serviceName,
              correlationId,
              timestamp: new Date().getTime(),
              ...options,
            },
          },
          confirmationFunction,
        );
      } catch (error) {
        clearTimeout(timerId);
        this.sendResponseEmitter.removeAllListeners(correlationId);
        reject(error);
      }
    });
  }

  public async notify<IMessage>(
    topic: string,
    message: IMessage,
    options?: Options.Publish,
  ): Promise<INotifyReply> {
    await this.initializationCheck();
    return new Promise<INotifyReply>(async (resolve, reject) => {
      const confirmationFunction = (err: any, ok: Replies.Empty) => {
        if (err !== null) {
          this.logger.error(`Publish failed: ${err.message}`);
          return reject(NACKED);
        }
        resolve({ status: 'ok' });
      };
      try {
        await this.rmqNestjsConnectService.publish(
          {
            exchange: this.options.exchange.exchange,
            routingKey: topic,
            content: this.serDes.serialize(message),
            options: {
              appId: this.options.serviceName,
              timestamp: new Date().getTime(),
              ...options,
            },
          },
          confirmationFunction,
        );
      } catch (error) {
        return reject(error);
      }
      if (this.extendedOptions?.typeChannel !== TypeChannel.CONFIRM_CHANNEL) {
        resolve({ status: 'ok' });
      }
    });
  }

  private async listenQueue(message: ConsumeMessage | null): Promise<void> {
    try {
      const route = this.getRouteByTopic(message.fields.routingKey);
      const consumer = this.getConsumer(route);
      const messageParse = this.deserializeMessage(message.content, consumer);
      const result = await this.handle(message, messageParse, consumer);
      if (message.properties.replyTo) {
        await this.sendReply(
          message.properties.replyTo,
          consumer,
          result,
          message.properties.correlationId,
        );
      }
      if (result.settle) this.settle(message, result.settle);
    } catch (error) {
      this.logger.error('Error processing message', { error, message });
      this.settle(message, 'nack');
    }
  }

  private settle(message: ConsumeMessage, how: 'ack' | 'nack') {
    if (this.rmqNestjsConnectService.isSettled(message)) return;
    if (how === 'ack') this.rmqNestjsConnectService.ack(message);
    else this.rmqNestjsConnectService.nack(message, false, false);
  }

  private async handle(
    message: ConsumeMessage,
    messageParse: any,
    consumer?: MetaTagEndpoint,
  ): Promise<IResult> {
    if (!consumer) return this.buildErrorResponse(NON_ROUTE);
    if (consumer.validate) {
      const { value, errorMessages } = await this.validate(messageParse, consumer.validate);
      if (errorMessages) return this.buildErrorResponse(errorMessages);
      messageParse = value;
    }
    const middlewareResult = await this.executeMiddlewares(consumer, message, messageParse);
    if (middlewareResult.settle) return middlewareResult;
    const interceptorsReversed = await this.interceptorsReverse(consumer, message, messageParse);
    if (middlewareResult.content != null) return { ...middlewareResult, settle: 'ack' };
    if (consumer.handler) {
      const result = await this.handleMessage(consumer.handler, messageParse, message);
      await this.reverseInterceptors(interceptorsReversed, result.content, message);
      return result;
    }
  }

  private async reverseInterceptors(
    interceptorsReversed: ReverseFunction[],
    result: any,
    message: ConsumeMessage,
  ) {
    for (const revers of interceptorsReversed.reverse()) await revers(result, message);
  }

  private async executeMiddlewares(
    consumer: MetaTagEndpoint,
    message: ConsumeMessage,
    messageParse: any,
  ): Promise<IResult> {
    const middlewares = this.getMiddlewares(consumer);
    const result: IResult = { content: null, headers: {} };
    try {
      for (const middleware of middlewares) {
        const middlewareResult = await middleware.use(message, messageParse);
        if (middlewareResult != undefined) result.content = middlewareResult;
      }
    } catch (error) {
      return {
        content: {},
        headers: this.rmqErrorService.buildError(error),
        settle: 'nack',
      };
    }
    return result;
  }

  private async interceptorsReverse(
    consumer: MetaTagEndpoint,
    message: ConsumeMessage,
    messageParse: any,
  ): Promise<ReverseFunction[]> {
    const interceptors: any = this.getInterceptors(consumer.interceptors);
    const interceptorsReversed: ReverseFunction[] = [];
    for (const intercept of interceptors) {
      const fnReversed = await intercept(message, messageParse);
      interceptorsReversed.push(fnReversed);
    }
    return interceptorsReversed;
  }

  private getInterceptors(consumerInterceptors: CallbackFunctionVariadic[]) {
    const moduleInterceptors = this.interceptors.map(token => {
      const instance = this.moduleRef.get(token);
      return instance.intercept.bind(instance);
    });
    return moduleInterceptors.concat(consumerInterceptors);
  }

  private getConsumer(route: string): MetaTagEndpoint {
    return this.rmqMessageTags.get(route) || this.rmqMessageTags.get(NON_ROUTE);
  }

  private deserializeMessage(content: Buffer, consumer?: MetaTagEndpoint) {
    return consumer?.serdes?.deserialize
      ? consumer.serdes.deserialize(content)
      : this.serDes.deserialize(content);
  }

  private getMiddlewares(consumer: MetaTagEndpoint): IRmqMiddleware[] {
    return this.middlewares.concat(consumer.middlewares).map((middleware: any) => new middleware());
  }

  private async validate(
    messageParse: unknown,
    paramType: new () => object,
  ): Promise<{ value?: object; errorMessages?: string }> {
    if (messageParse === null || typeof messageParse !== 'object' || Array.isArray(messageParse)) {
      return { errorMessages: NOT_OBJECT_MESSAGE };
    }
    const value = plainToInstance(paramType, messageParse);
    // Must be set explicitly: class-validator skips this check when no options are passed.
    const errors = await validate(value, { forbidUnknownValues: true });
    if (errors.length) return { errorMessages: this.collectErrorMessages(errors).join('; ') };
    return { value };
  }

  private collectErrorMessages(errors: ValidationError[], parentPath = ''): string[] {
    return errors.flatMap(({ property, constraints, children }) => [
      ...Object.values(constraints ?? {}).map(message => parentPath + message),
      ...this.collectErrorMessages(children ?? [], `${parentPath}${property}.`),
    ]);
  }

  private async handleMessage(
    handler: IConsumeFunction,
    messageParse: string,
    message: ConsumeMessage,
  ): Promise<IResult> {
    const result = { content: {}, headers: {} };
    try {
      result.content = (await handler(messageParse, message)) || {};
    } catch (error) {
      result.headers = this.rmqErrorService.buildError(error);
    }
    return result;
  }

  private async sendReply(
    replyTo: string,
    consumer: MetaTagEndpoint | undefined,
    result: IResult,
    correlationId: string,
  ) {
    const serializedResult =
      consumer?.serdes?.serialize(result.content) || this.serDes.serialize(result.content);
    await this.rmqNestjsConnectService.sendToReplyQueue({
      replyTo,
      content: serializedResult,
      headers: result.headers,
      correlationId,
    });
  }

  private async listenReplyQueue(message: ConsumeMessage | null): Promise<void> {
    if (message.properties.correlationId) {
      this.sendResponseEmitter.emit(message.properties.correlationId, message);
    }
  }

  private async bindQueueExchange() {
    const { queue: queueName, consumeOptions } = this.options.queue;
    if (!this.rmqMessageTags?.size) return this.logger.warn(NON_DECLARED_ROUTE);
    const queue = await this.rmqNestjsConnectService.assertQueue(
      TypeQueue.QUEUE,
      this.options.queue,
    );
    for (const key of this.rmqMessageTags.keys()) {
      await this.rmqNestjsConnectService.bindQueue({
        queue: queue.queue,
        source: this.exchange.exchange,
        pattern: key.toString(),
      });
    }
    await this.rmqNestjsConnectService.listenQueue(
      queueName,
      this.listenQueue.bind(this),
      consumeOptions,
    );
  }

  private async assertReplyQueue() {
    const { queue, options, consumeOptions } = this.options.replyTo;
    this.replyToQueue = await this.rmqNestjsConnectService.assertQueue(TypeQueue.REPLY_QUEUE, {
      queue,
      options,
    });
    await this.rmqNestjsConnectService.listenReplyQueue(
      this.replyToQueue.queue,
      this.listenReplyQueue.bind(this),
      consumeOptions,
    );
  }

  private buildErrorResponse(errorMessage: string): IResult {
    return {
      content: {},
      headers: this.rmqErrorService.buildError(
        new RMQError(errorMessage, this.options.serviceName),
      ),
      settle: 'nack',
    };
  }

  public ack(...params: Parameters<Channel['ack']>): ReturnType<Channel['ack']> {
    return this.rmqNestjsConnectService.ack(...params);
  }

  public nack(...params: Parameters<Channel['nack']>): ReturnType<Channel['nack']> {
    return this.rmqNestjsConnectService.nack(...params);
  }

  private async initializationCheck() {
    if (this.isInitialized) return;
    await new Promise<void>(resolve => setTimeout(resolve, INITIALIZATION_STEP_DELAY));
    await this.initializationCheck();
  }

  private getRouteByTopic(topic: string): string {
    for (const route of this.rmqMessageTags.keys()) {
      const regex = toRegex(route);
      const isMatch = regex.test(topic);
      if (isMatch) return route;
    }
    return '';
  }

  private scanMetaTags() {
    this.rmqMessageTags = this.metaTagsScannerService.scan(RMQ_MESSAGE_META_TAG, this.moduleToken);
  }

  async onModuleDestroy() {
    this.sendResponseEmitter.removeAllListeners();
  }
}
