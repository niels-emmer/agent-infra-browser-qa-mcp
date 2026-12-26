import assert from "node:assert/strict";
import { test } from "node:test";
import { BusyError, Semaphore } from "../src/limits.js";

test("semaphore limits concurrency and hands off to the queued waiter", async () => {
  const semaphore = new Semaphore(1, 1000);
  const release1 = await semaphore.acquire();
  assert.equal(semaphore.inUse, 1);

  let secondAcquired = false;
  const second = semaphore.acquire().then((release) => {
    secondAcquired = true;
    return release;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(secondAcquired, false);
  assert.equal(semaphore.queued, 1);

  release1();
  const release2 = await second;
  assert.equal(secondAcquired, true);
  release2();
  assert.equal(semaphore.inUse, 0);
  assert.equal(semaphore.queued, 0);
});

test("semaphore rejects with BusyError when the queue wait times out", async () => {
  const semaphore = new Semaphore(1, 30);
  const release = await semaphore.acquire();
  await assert.rejects(semaphore.acquire(), (err: unknown) => err instanceof BusyError && err.code === "server_busy");
  release();
  assert.equal(semaphore.inUse, 0);
});

test("release is idempotent", async () => {
  const semaphore = new Semaphore(2, 100);
  const release = await semaphore.acquire();
  release();
  release();
  assert.equal(semaphore.inUse, 0);
});
