import { Inject, Injectable, LoggerService, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import {
  ALREADY_SETTLED,
  CLOSE_EVENT,
  CLOSE_MESSAGE,
  CONNECT_BLOCKED,
  CONNECT_BLOCKED_MESSAGE,
  CONNECT_ERROR,
  CONNECT_FAILED_MESSAGE,
  INITIALIZATION_STEP_DELAY,
  NOT_CONNECTED,
  RECONNECTION_INTERVAL,
  RMQ_OPTIONS,
  ROOT_MODULE_DECLARED,
  STALE_MESSAGE,
  SUCCESSFUL_CONNECT,
} from './constants';
import {
  Channel,
  ConfirmChannel,
  Connection,
  ConsumeMessage,
  Message,
  Options,
  Replies,
  connect,
} from 'amqplib';
import {
  IRMQConnectConfig,
  IExchange,
  IQueue,
  TypeQueue,
  IBindQueue,
  ISendMessage,
  ISendToReplyQueueOptions,
  TypeChannel,
  IRMQOptions,
  IPrefetch,
} from './interfaces';

import { RQMColorLogger } from './common';

@Injectable()
export class RmqNestjsConnectService implements OnModuleInit, OnModuleDestroy {
  private connection: Connection = null;
  private baseChannel: Channel | ConfirmChannel = null;
  private replyToChannel: Channel = null;
  public isConnected = false;
  private logger: LoggerService;
  private isInitialized = false;
  private isClosing = false;
  private reconnectTimer: NodeJS.Timeout = null;
  private recovery: Promise<void> = null;
  private readonly setups: (() => Promise<void>)[] = [];
  private readonly deliveredOn = new WeakMap<Message, Channel>();
  private readonly settled = new WeakSet<Message>();
  private readonly settledUpTo = new WeakMap<Channel, number>();
  constructor(
    @Inject(RMQ_OPTIONS)
    private readonly RMQOptions: IRMQOptions,
  ) {
    this.logger = RMQOptions.extendedOptions?.appOptions?.logger
      ? RMQOptions.extendedOptions.appOptions.logger
      : new RQMColorLogger(RMQOptions.extendedOptions?.appOptions?.logMessages);
  }

  async onModuleInit(): Promise<void> {
    if (this.isInitialized) throw Error(ROOT_MODULE_DECLARED);
    await this.setUpConnect(this.RMQOptions.connectOptions);
    this.isInitialized = true;
  }

  /**
   * Runs the setup now and again after every reconnect. Everything that lives on a channel
   * (exchanges, queues, bindings, consumers) has to be declared through it.
   */
  async addSetup(setup: () => Promise<void>): Promise<void> {
    await this.initializationCheck();
    await setup();
    this.setups.push(setup);
  }

  /** Resolves once a running recovery is over, whether it succeeded or not. */
  async waitForRecovery(): Promise<void> {
    await this.recovery?.catch(() => {});
  }

  async assertExchange(options: IExchange): Promise<Replies.AssertExchange> {
    try {
      await this.initializationCheck();
      const exchange = await this.baseChannel.assertExchange(
        options.exchange,
        options.type,
        options.options,
      );
      return exchange;
    } catch (error) {
      throw new Error(`Failed to assert exchange '${options.exchange}': ${error.message}`);
    }
  }

  ack(...params: Parameters<Channel['ack']>): ReturnType<Channel['ack']> {
    if (this.claim(params[0], params[1])) this.baseChannel.ack(...params);
  }

  nack(...params: Parameters<Channel['nack']>): ReturnType<Channel['nack']> {
    if (this.claim(params[0], params[1])) this.baseChannel.nack(...params);
  }

  /** True if the message needs no `ack` or `nack` anymore, or never did (`noAck: true`). */
  isSettled(message: Message): boolean {
    const upTo = this.settledUpTo.get(this.channelOf(message)) ?? 0;
    return this.settled.has(message) || message.fields.deliveryTag <= upTo;
  }

  /** RabbitMQ closes the channel when a message is settled twice or on another channel. */
  private claim(message: Message, allUpTo = false): boolean {
    const channel = this.channelOf(message);
    if (!channel || channel !== this.baseChannel) {
      this.logger.warn(STALE_MESSAGE);
      return false;
    }
    if (this.isSettled(message)) {
      this.logger.warn(ALREADY_SETTLED);
      return false;
    }
    this.settled.add(message);
    if (allUpTo) this.settledUpTo.set(channel, message.fields.deliveryTag);
    return true;
  }

  private channelOf(message: Message): Channel {
    return this.deliveredOn.get(message) ?? this.baseChannel;
  }

  async assertQueue(typeQueue: TypeQueue, options?: IQueue): Promise<Replies.AssertQueue> {
    await this.initializationCheck();
    try {
      if (typeQueue == TypeQueue.QUEUE) {
        return this.baseChannel.assertQueue(options.queue, options.options);
      }
      return await this.replyToChannel.assertQueue(options.queue, options.options);
    } catch (error) {
      throw new Error(`Failed to assert ${typeQueue} queue: ${error}`);
    }
  }

  async getBaseChannel() {
    await this.initializationCheck();
    await this.waitForRecovery();
    this.assertConnected();
    return this.baseChannel;
  }

  async bindQueue(bindQueue: IBindQueue): Promise<void> {
    await this.initializationCheck();
    try {
      await this.baseChannel.bindQueue(
        bindQueue.queue,
        bindQueue.source,
        bindQueue.pattern,
        bindQueue.args,
      );
    } catch (error) {
      throw new Error(`Failed to Bind Queue ,source:${bindQueue.source} queue: ${bindQueue.queue}`);
    }
  }

  async sendToReplyQueue(sendToQueueOptions: ISendToReplyQueueOptions) {
    try {
      await this.initializationCheck();
      this.replyToChannel.sendToQueue(sendToQueueOptions.replyTo, sendToQueueOptions.content, {
        correlationId: sendToQueueOptions.correlationId,
        headers: sendToQueueOptions.headers,
      });
    } catch (error) {
      throw new Error(`Failed to send Reply Queue`);
    }
  }

  async listenReplyQueue(
    queue: string,
    listenQueue: (msg: ConsumeMessage | null) => void,
    consumeOptions?: Options.Consume,
  ) {
    try {
      await this.replyToChannel.consume(
        queue,
        this.onDelivery(this.replyToChannel, queue, listenQueue),
        consumeOptions || {
          noAck: true,
        },
      );
    } catch (error) {
      throw new Error(`Failed to send listen Reply Queue`);
    }
  }

  async listenQueue(
    queue: string,
    listenQueue: (msg: ConsumeMessage | null) => void,
    consumeOptions?: Options.Consume,
  ): Promise<void> {
    try {
      await this.baseChannel.consume(
        queue,
        this.onDelivery(this.baseChannel, queue, listenQueue, consumeOptions?.noAck),
        consumeOptions || {
          noAck: false,
        },
      );
    } catch (error) {
      throw new Error(`Failed to listen Queue`);
    }
  }

  async publish(
    sendMessage: ISendMessage,
    confirmationFunction?: (err: any, ok: Replies.Empty) => void,
  ): Promise<void> {
    try {
      await this.initializationCheck();
      await this.waitForRecovery();
      this.assertConnected();
      this.baseChannel.publish(
        sendMessage.exchange,
        sendMessage.routingKey,
        sendMessage.content,
        {
          replyTo: sendMessage.options.replyTo,
          correlationId: sendMessage.options.correlationId,
        },
        confirmationFunction,
      );
    } catch (error) {
      throw new Error(`Failed to send message ${error}`);
    }
  }

  private onDelivery(
    channel: Channel,
    queue: string,
    listenQueue: (msg: ConsumeMessage | null) => void,
    noAck = false,
  ) {
    return (message: ConsumeMessage | null) => {
      if (!message) {
        this.logger.error(`Consumer of queue '${queue}' was cancelled by RabbitMQ`);
        this.closeConnection(this.connection);
        return;
      }
      this.deliveredOn.set(message, channel);
      if (noAck) this.settled.add(message);
      listenQueue(message);
    };
  }

  private assertConnected() {
    if (!this.isConnected) throw new Error(NOT_CONNECTED);
  }

  private async setUpConnect(connectOptions: IRMQConnectConfig): Promise<void> {
    const connection = await connect(
      connectOptions,
      this.RMQOptions.extendedOptions?.socketOptions,
    );
    let isLost = false;
    connection.on(CLOSE_EVENT, err => {
      isLost = true;
      // While connecting, the failed setup below reports the loss.
      if (!this.isConnected || this.connection !== connection) return;
      this.resetConnection();
      if (this.isClosing) return;
      this.logger.error(`${CLOSE_MESSAGE}: ${err?.message}`);
      this.reconnect(connectOptions);
    });
    connection.on(CONNECT_ERROR, err => {
      this.logger.error(`${CONNECT_FAILED_MESSAGE}: ${err.message}`);
    });
    connection.on(CONNECT_BLOCKED, reason => {
      this.logger.error(`${CONNECT_BLOCKED_MESSAGE}: ${reason}`);
    });

    this.connection = connection;
    this.recovery = this.recover();
    try {
      await this.recovery;
      if (isLost || this.isClosing) throw new Error(NOT_CONNECTED);
      this.isConnected = true;
      this.logger.log(SUCCESSFUL_CONNECT);
    } catch (error) {
      this.resetConnection();
      await this.closeConnection(connection);
      throw error;
    } finally {
      this.recovery = null;
    }
  }

  private async recover(): Promise<void> {
    await this.setUpChannels();
    for (const setup of this.setups) await setup();
  }

  private resetConnection() {
    this.isConnected = false;
    this.connection = null;
    this.baseChannel = null;
    this.replyToChannel = null;
  }

  private async closeConnection(connection: Connection): Promise<void> {
    try {
      await connection?.close();
    } catch {
      // already closed
    }
  }

  private reconnect(options: IRMQConnectConfig): void {
    if (this.isClosing) return;
    this.logger.log('Attempting to reconnect...');
    this.reconnectTimer = setTimeout(async () => {
      try {
        await this.setUpConnect(options);
      } catch (err) {
        this.logger.error(`Reconnection failed: ${err.message}`);
        this.reconnect(options);
      }
    }, RECONNECTION_INTERVAL);
  }

  private async setUpChannels() {
    try {
      const { extendedOptions } = this.RMQOptions;
      const isConfirmChannel = extendedOptions?.typeChannel === TypeChannel.CONFIRM_CHANNEL;
      this.baseChannel = isConfirmChannel
        ? await this.createConfirmChannel()
        : await this.createChannel();
      this.replyToChannel = await this.createChannel();
      if (extendedOptions?.prefetch) await this.prefetch(extendedOptions.prefetch);
    } catch (error) {
      console.error('Error setting up channels:', error);
      throw error;
    }
  }

  private prefetch(prefetch: IPrefetch): Promise<Replies.Empty> {
    return this.baseChannel.prefetch(prefetch.count, prefetch.isGlobal);
  }

  async sendToQueue(queue: string, content: Buffer, options?: Options.Publish): Promise<boolean> {
    try {
      await this.initializationCheck();
      await this.waitForRecovery();
      this.assertConnected();
      return this.baseChannel.sendToQueue(queue, content, options);
    } catch (error) {
      throw new Error(`Failed to send message ${error}`);
    }
  }

  private async initializationCheck() {
    if (this.isInitialized) return;
    await new Promise<void>(resolve => setTimeout(resolve, INITIALIZATION_STEP_DELAY));
    await this.initializationCheck();
  }

  private async createChannel() {
    return this.watchChannel(await this.connection.createChannel());
  }

  private async createConfirmChannel() {
    return this.watchChannel(await this.connection.createConfirmChannel());
  }

  /** A closed channel takes its consumers with it, so the whole connection is set up again. */
  private watchChannel<T extends Channel>(channel: T): T {
    const { connection } = this;
    channel.on(CONNECT_ERROR, err => this.logger.error(`Channel error: ${err.message}`));
    channel.on(CLOSE_EVENT, () => {
      if (!this.isClosing) this.closeConnection(connection);
    });
    return channel;
  }

  async onModuleDestroy(): Promise<void> {
    this.isClosing = true;
    clearTimeout(this.reconnectTimer);
    await this.waitForRecovery();
    if (!this.isConnected) return;
    const { connection } = this;
    try {
      await this.baseChannel.close();
      await this.replyToChannel.close();
    } catch (error) {
      this.logger.warn(`Failed to close channels: ${error.message}`);
    }
    await this.closeConnection(connection);
  }
}
