import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Semaphore, SemaphoreTimeoutError } from './concurrency.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('同时运行的任务数不超过上限', async () => {
  const sem = new Semaphore(2);
  let running = 0;
  let peak = 0;

  const task = async () => {
    running += 1;
    peak = Math.max(peak, running);
    await sleep(10);
    running -= 1;
  };

  await Promise.all(Array.from({ length: 8 }, () => sem.run(task)));
  assert.equal(peak, 2, '峰值并发应等于 limit');
  assert.equal(sem.running, 0, '全部结束后应释放干净');
});

test('limit 为 1 时任务严格串行', async () => {
  const sem = new Semaphore(1);
  const order: number[] = [];

  await Promise.all(
    [1, 2, 3].map((n) =>
      sem.run(async () => {
        order.push(n);
        await sleep(5);
      }),
    ),
  );
  assert.deepEqual(order, [1, 2, 3], '应按 FIFO 顺序执行');
});

test('超出上限的任务排队，而不是被拒绝', async () => {
  const sem = new Semaphore(1);
  let finished = 0;

  const first = sem.run(async () => {
    await sleep(30);
    finished += 1;
  });
  await sleep(5);
  assert.equal(sem.queued, 0, '第一个任务已占满槽位');

  const second = sem.run(async () => {
    finished += 1;
  });
  await sleep(5);
  assert.equal(sem.queued, 1, '第二个任务应在排队');

  await Promise.all([first, second]);
  assert.equal(finished, 2);
});

test('run 返回任务的返回值', async () => {
  const sem = new Semaphore(1);
  assert.equal(await sem.run(async () => 42), 42);
});

test('任务抛错时错误向上传递，且槽位被释放', async () => {
  const sem = new Semaphore(1);

  await assert.rejects(
    () =>
      sem.run(async () => {
        throw new Error('boom');
      }),
    /boom/,
  );

  assert.equal(sem.running, 0, '抛错后槽位必须释放');
  // 池子没被污染，后续任务仍能正常执行
  assert.equal(await sem.run(async () => 'ok'), 'ok');
});

test('排队超时会以 SemaphoreTimeoutError 拒绝', async () => {
  const sem = new Semaphore(1);

  const blocker = sem.run(() => sleep(100));

  await assert.rejects(() => sem.acquire(10), (err: unknown) => {
    assert.ok(err instanceof SemaphoreTimeoutError);
    assert.equal(err.name, 'SemaphoreTimeoutError');
    return true;
  });

  await blocker;
});

test('超时退出的等待者不会占用槽位', async () => {
  const sem = new Semaphore(1);
  const blocker = sem.run(() => sleep(40));

  await assert.rejects(() => sem.acquire(5));
  await blocker;

  assert.equal(sem.running, 0);
  assert.equal(sem.queued, 0, '超时的等待者应从队列中移除');
  // 槽位没有被泄漏，仍能立刻拿到
  const release = await sem.acquire();
  assert.equal(sem.running, 1);
  release();
  assert.equal(sem.running, 0);
});

test('release 幂等，重复调用不会放大并发额度', async () => {
  const sem = new Semaphore(1);
  const release = await sem.acquire();
  release();
  release();
  release();
  assert.equal(sem.running, 0);

  // 额度没有被放大：应仍只能同时跑 1 个
  const release2 = await sem.acquire();
  assert.equal(sem.running, 1);
  release2();
});

test('limit 不是正整数时构造直接报错', () => {
  assert.throws(() => new Semaphore(0), /positive integer/);
  assert.throws(() => new Semaphore(-1), /positive integer/);
  assert.throws(() => new Semaphore(1.5), /positive integer/);
});

test('running / queued 计数反映真实状态', async () => {
  const sem = new Semaphore(2);
  assert.equal(sem.running, 0);
  assert.equal(sem.queued, 0);

  const r1 = await sem.acquire();
  const r2 = await sem.acquire();
  assert.equal(sem.running, 2);

  const p3 = sem.acquire();
  assert.equal(sem.queued, 1);

  r1();
  await p3;
  assert.equal(sem.running, 2);
  assert.equal(sem.queued, 0);
  r2();
  (await p3)();
  assert.equal(sem.running, 0);
});
