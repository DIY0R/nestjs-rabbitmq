import { Injectable, Module } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Channel, ConsumeMessage } from 'amqplib';
import {
  IRmqMiddleware,
  MessageRoute,
  RmqGlobalService,
  RmqMiddleware,
  RmqModule,
  RMQValidate,
  RmqService,
  TypeChannel,
} from '../lib';
import { MyClass } from './mocks/dto/myClass.dto';

const EXCHANGE = 'settle-test';
const QUEUE = 'settle-test';
const DEAD_LETTERS = 'settle-test-dead';
const PREFETCH = 2;

class ReturnMiddleware implements IRmqMiddleware {
  async use() {
    return { early: true };
  }
}
class ThrowMiddleware implements IRmqMiddleware {
  async use() {
    throw new Error('Forbidden');
  }
}

const held: ConsumeMessage[] = [];
let handled = 0;

@Injectable()
class Events {
  constructor(private readonly rmqService: RmqService) {}

  @MessageRoute('echo')
  echo(content: any, message: ConsumeMessage) {
    handled++;
    this.rmqService.ack(message);
    return content;
  }

  @MessageRoute('valid')
  @RMQValidate()
  valid(content: MyClass, message: ConsumeMessage) {
    this.rmqService.ack(message);
  }

  @MessageRoute('middleware.return')
  @RmqMiddleware(ReturnMiddleware)
  middlewareReturn() {}

  @MessageRoute('middleware.throw')
  @RmqMiddleware(ThrowMiddleware)
  middlewareThrow() {}

  @MessageRoute('twice')
  twice(content: any, message: ConsumeMessage) {
    this.rmqService.ack(message);
    this.rmqService.ack(message);
    this.rmqService.nack(message);
  }

  @MessageRoute('reply.fails')
  replyFails(content: any, message: ConsumeMessage) {
    this.rmqService.ack(message);
    const circular: any = {};
    circular.self = circular;
    return circular;
  }

  @MessageRoute('hold')
  hold(content: any, message: ConsumeMessage) {
    held.push(message);
  }
}

describe.each([
  ['noAck: false', false],
  ['noAck: true', true],
])('settling messages with %s', (_, noAck) => {
  let module: TestingModule;
  let rmqService: RmqService;
  let globalService: RmqGlobalService;
  let channel: Channel;
  const queue = `${QUEUE}-${noAck}`;
  const deadLetters = `${DEAD_LETTERS}-${noAck}`;

  const publish = (topic: string, content: string) =>
    channel.publish(EXCHANGE, topic, Buffer.from(content));
  const deadCount = async () => (await channel.checkQueue(deadLetters)).messageCount;
  const until = async (condition: () => Promise<boolean> | boolean) => {
    const deadline = Date.now() + 3000;
    while (!(await condition())) {
      if (Date.now() > deadline) throw new Error('Condition was not met in time');
      await delay(10);
    }
  };
  // The consumer is neither stuck at the prefetch limit nor was its channel closed.
  const expectHealthy = async () => {
    expect(await rmqService.send('echo', { a: 1 }, { timeout: 1500 })).toEqual({ a: 1 });
    expect(await globalService.channel).toBe(channel);
  };

  beforeAll(async () => {
    held.length = 0;
    @Module({
      imports: [
        RmqModule.forRoot({
          connectOptions: {
            username: 'for-test',
            password: 'for-test',
            hostname: 'localhost',
            port: 5672,
            vhost: 'local',
            protocol: 'amqp',
          },
          extendedOptions: {
            typeChannel: TypeChannel.CONFIRM_CHANNEL,
            prefetch: { count: PREFETCH, isGlobal: false },
          },
        }),
        RmqModule.forFeature({
          exchange: { exchange: EXCHANGE, type: 'topic', options: { autoDelete: true } },
          queue: {
            queue,
            options: {
              autoDelete: true,
              deadLetterExchange: '',
              deadLetterRoutingKey: deadLetters,
            },
            consumeOptions: { noAck },
          },
          replyTo: { queue: '', options: { exclusive: true }, consumeOptions: { noAck: true } },
        }),
      ],
      providers: [Events],
    })
    class AppModule {}

    module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    await module.init();
    rmqService = module.get(RmqService, { strict: false });
    globalService = module.get(RmqGlobalService, { strict: false });
    channel = await globalService.channel;
    await channel.assertQueue(deadLetters, { exclusive: true });
    await channel.bindQueue(queue, EXCHANGE, 'unknown');
  });

  beforeEach(async () => {
    await channel.purgeQueue(deadLetters);
  });

  afterAll(async () => {
    await module?.close();
  });

  it.each([
    ['malformed content', 'echo', 'not json'],
    ['failed validation', 'valid', '{"name":1}'],
    ['no matching route', 'unknown', '{}'],
    ['a middleware that throws', 'middleware.throw', '{}'],
  ])('rejects messages with %s', async (_, topic, content) => {
    for (let i = 0; i < PREFETCH + 1; i++) publish(topic, content);
    if (!noAck) await until(async () => (await deadCount()) === PREFETCH + 1);
    await delay(100);
    await expectHealthy();
  });

  it('answers a request that has no matching route', async () => {
    await expect(rmqService.send('unknown', {}, { timeout: 1500 })).rejects.toThrow(
      'There is no that route',
    );
  });

  it('acknowledges messages answered by a middleware', async () => {
    for (let i = 0; i < PREFETCH + 1; i++) {
      const reply = await rmqService.send('middleware.return', {}, { timeout: 1500 });
      expect(reply).toEqual({ early: true });
    }
    await expectHealthy();
    expect(await deadCount()).toBe(0);
  });

  it.each(['twice', 'reply.fails'])('settles a message only once: %s', async topic => {
    rmqService.send(topic, {}, { timeout: 100 }).catch(() => {});
    await delay(200);
    await expectHealthy();
    expect(await deadCount()).toBe(0);
  });

  it('knows which messages were settled with allUpTo', async () => {
    held.length = 0;
    publish('hold', '{}');
    publish('hold', '{}');
    await until(() => held.length === 2);
    rmqService.ack(held[1], true);
    rmqService.ack(held[0]);
    await delay(100);
    await expectHealthy();
  });

  it('leaves a message to the handler once it was called', async () => {
    if (noAck) return;
    held.length = 0;
    handled = 0;
    for (let i = 0; i < PREFETCH; i++) publish('hold', '{}');
    await until(() => held.length === PREFETCH);
    publish('echo', '{}');
    await delay(200);
    expect(handled).toBe(0);
    held.forEach(message => rmqService.nack(message, false, false));
    await until(async () => handled === 1 && (await deadCount()) === PREFETCH);
    await expectHealthy();
  });
});

function delay(time: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, time));
}
