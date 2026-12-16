import type { Db } from './db.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/**
 * `db.transaction` と同じだが、本体が投げた後の `rollback` も失敗したら、`rollback` の失敗ではなく本体のエラーを投げる。
 * drizzle（node-postgres）は本体の失敗を受けて同じ接続へ `rollback` を打ち、その失敗で本体のエラーを置き換える。
 * 期限切れ（`PgTimeoutError`）や切断では接続が既に閉じているので、呼び手に届くのは
 * `Failed query: rollback <- Client was closed and is not queryable` だけになり、何が遅かったのかが消える。
 * 閉じた接続のトランザクションはサーバーの側で取り消されているので、`rollback` の失敗を捨てても半端な書き込みは残らない。
 */
export async function transactionKeepingCause<T>(db: Db, body: (tx: Tx) => Promise<T>): Promise<T> {
  let bodyError: { error: unknown } | undefined;
  try {
    return await db.transaction(async (tx) => {
      try {
        return await body(tx);
      } catch (error) {
        bodyError = { error };
        throw error;
      }
    });
  } catch (error) {
    throw bodyError === undefined ? error : bodyError.error;
  }
}
