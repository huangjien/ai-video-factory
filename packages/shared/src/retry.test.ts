import { describe, expect, it, vi } from "vitest";
import { retry } from "./retry.js";

const instantSleep = () => Promise.resolve();

describe("retry", () => {
  it("returns the first success without sleeping", async () => {
    const sleepFn = vi.fn(instantSleep);
    await expect(retry(async () => 7, { sleepFn })).resolves.toBe(7);
    expect(sleepFn).not.toHaveBeenCalled();
  });

  it("retries transient failures and preserves the result", async () => {
    let calls = 0;
    const value = await retry(
      async () => {
        calls += 1;
        if (calls < 3) throw new Error("flaky");
        return "ok";
      },
      { sleepFn: instantSleep },
    );
    expect(value).toBe("ok");
    expect(calls).toBe(3);
  });

  it("never retries when isRetriable rejects the error", async () => {
    let calls = 0;
    const err = new Error("400 bad request");
    await expect(
      retry(
        () => {
          calls += 1;
          throw err;
        },
        { isRetriable: (e) => !/400/.test(String(e)), sleepFn: instantSleep },
      ),
    ).rejects.toBe(err);
    expect(calls).toBe(1);
  });

  it("stops after delaysMs.length + 1 attempts and rethrows the last error", async () => {
    let calls = 0;
    const err = new Error("always down");
    await expect(
      retry(
        () => {
          calls += 1;
          throw err;
        },
        { delaysMs: [1, 1], sleepFn: instantSleep },
      ),
    ).rejects.toBe(err);
    expect(calls).toBe(3);
  });

  it("waits the scheduled delays between attempts", async () => {
    const waits: number[] = [];
    let calls = 0;
    await retry(
      () => {
        calls += 1;
        if (calls === 1) throw new Error("once");
        return Promise.resolve(null);
      },
      { delaysMs: [5, 9], sleepFn: (ms) => (waits.push(ms), Promise.resolve()) },
    );
    expect(waits).toEqual([5]);
  });

  it("wraps non-Error throwables in an Error", async () => {
    await expect(
      retry(
        () => Promise.reject("boom-string"),
        { sleepFn: instantSleep, delaysMs: [1] },
      ),
    ).rejects.toThrow("boom-string");
  });

  it("defaults to the 1s/2s/4s backoff ladder", async () => {
    const waits: number[] = [];
    await expect(
      retry(() => Promise.reject(new Error("down")), {
        sleepFn: (ms) => (waits.push(ms), Promise.resolve()),
      }),
    ).rejects.toThrow("down");
    expect(waits).toEqual([1000, 2000, 4000]);
  });
});
