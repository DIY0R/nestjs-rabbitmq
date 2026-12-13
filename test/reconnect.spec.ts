import { Injectable, Module } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ConsumeMessage } from 'amqplib';
import { AddressInfo, connect, createServer, Server, Socket } from 'node:net';
import { MessageRoute, RmqGlobalService, RmqModule, RmqService, TypeChannel } from '../lib';

jest.mock('../lib/constants', () => ({
  ...jest.requireActual('../lib/constants'),
  RECONNECTION_INTERVAL: 200,
}));

const RMQ_PORT = 5672;
const EXCHANGE = 'reconnect-test';
const QUEUE = 'reconnect-test';

/** Sits between the library and RabbitMQ, so the tests can break the connection. */
class Proxy {
  private server: Server;
  private sockets = new Set<Socket>();
  public port = 0;
  public accepted = 0;

  async start() {
    this.server = createServer(client => {
      this.accepted++;
      const broker = connect(RMQ_PORT, 'localhost');
      for (const socket of [client, broker]) {
        this.sockets.add(socket);
        socket.on('error', () => {});
        socket.on('close', () => {
          this.sockets.delete(socket);
          client.destroy();
          broker.destroy();
        });
      }
      client.pipe(broker).pipe(client);
    });
    await new Promise<void>(resolve => this.server.listen(this.port, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }

  drop() {
    this.sockets.forEach(socket => socket.destroy());
  }

  async stop() {
    const closed = new Promise(resolve => this.server.close(resolve));
    this.drop();
    await closed;
  }
}

let release: () => void;
let slowCalls = 0;

@Injectable()
class Events {
  constructor(private readonly rmqService: RmqService) {}

  @MessageRoute('echo')
  echo(content: any, message: ConsumeMessage) {
    this.rmqService.ack(message);
    return content;
  }

  @MessageRoute('slow')
  async slow(content: any, message: ConsumeMessage) {
    slowCalls++;
    if (slowCalls === 1) await new Promise<void>(resolve => (release = resolve));
    this.rmqService.ack(message);
  }
}

const replyTo = { queue: '', options: { exclusive: true }, consumeOptions: { noAck: true } };

describe.each([
  ['confirm channel', TypeChannel.CONFIRM_CHANNEL],
  ['regular channel', TypeChannel.CHANNEL],
])('reconnect with %s', (_, typeChannel) => {
  const proxy = new Proxy();
  let module: TestingModule;
  let rmqService: RmqService;
  let globalService: RmqGlobalService;

  const until = async (condition: () => boolean) => {
    const deadline = Date.now() + 4000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error('Condition was not met in time');
      await delay(10);
    }
  };
  const recovered = async (connections: number) => {
    await until(() => proxy.accepted > connections && rmqService.healthCheck());
  };
  const expectWorking = async () => {
    const options = { timeout: 2000 };
    expect(await rmqService.send('echo', { a: 1 }, options)).toEqual({ a: 1 });
    expect(await globalService.send(EXCHANGE, 'echo', { b: 2 }, options)).toEqual({ b: 2 });
  };

  beforeAll(async () => {
    slowCalls = 0;
    await proxy.start();

    @Module({
      imports: [
        RmqModule.forRoot({
          connectOptions: {
            username: 'for-test',
            password: 'for-test',
            hostname: '127.0.0.1',
            port: proxy.port,
            vhost: 'local',
            protocol: 'amqp',
          },
          extendedOptions: { typeChannel, globalBroker: { replyTo } },
        }),
        RmqModule.forFeature({
          exchange: { exchange: EXCHANGE, type: 'topic', options: { autoDelete: true } },
          // Survives the short disconnects of the tests and removes itself afterwards.
          queue: { queue: QUEUE, options: { expires: 10000 }, consumeOptions: { noAck: false } },
          replyTo,
        }),
      ],
      providers: [Events],
    })
    class AppModule {}

    module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    await module.init();
    rmqService = module.get(RmqService, { strict: false });
    globalService = module.get(RmqGlobalService, { strict: false });
  });

  afterAll(async () => {
    await module?.close();
    await proxy.stop();
  });

  it('works before the connection is lost', expectWorking);

  it('restores consumers and reply queues when the connection drops', async () => {
    const { accepted } = proxy;
    proxy.drop();
    await recovered(accepted);
    await expectWorking();
  });

  it('keeps retrying during an outage and rejects instead of crashing', async () => {
    const { accepted } = proxy;
    await proxy.stop();
    await until(() => !rmqService.healthCheck());
    const message = 'No connection to RabbitMQ';
    await expect(rmqService.notify('echo', {})).rejects.toThrow(message);
    await expect(rmqService.send('echo', {})).rejects.toThrow(message);
    await expect(globalService.notify(EXCHANGE, 'echo', {})).rejects.toThrow(message);
    await expect(globalService.send(EXCHANGE, 'echo', {})).rejects.toThrow(message);
    await expect(globalService.sendToQueue(QUEUE, {})).rejects.toThrow(message);
    await delay(1000);
    expect(rmqService.healthCheck()).toBe(false);

    await proxy.start();
    await recovered(accepted);
    await expectWorking();
  });

  it('does not settle a message on another channel than the one that delivered it', async () => {
    const { accepted } = proxy;
    await rmqService.notify('slow', {});
    await until(() => slowCalls === 1);
    proxy.drop();
    await recovered(accepted);
    await until(() => slowCalls === 2);
    release();
    await delay(200);
    expect(proxy.accepted).toBe(accepted + 1);
    await expectWorking();
  });

  it('recovers when the channel is closed by an error', async () => {
    const { accepted } = proxy;
    const channel = await globalService.channel;
    await expect(channel.checkQueue('reconnect-test-missing')).rejects.toThrow('NOT_FOUND');
    await recovered(accepted);
    await expectWorking();
  });

  it('recovers when the queue is deleted', async () => {
    const { accepted } = proxy;
    const channel = await globalService.channel;
    await channel.deleteQueue(QUEUE);
    await recovered(accepted);
    await expectWorking();
  });

  it('does not reconnect after the application is closed', async () => {
    const { accepted } = proxy;
    await module.close();
    await delay(500);
    expect(rmqService.healthCheck()).toBe(false);
    expect(proxy.accepted).toBe(accepted);
    module = null;
  });
});

function delay(time: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, time));
}
