import type { Post } from './store.ts';

/** O envio pode ter saído, mas não houve confirmação. */
export class UncertainError extends Error {}

export interface Publisher {
  /** Publica e devolve a referência do story. */
  publish(post: Post): Promise<string>;
  /** Procura um story já publicado para este post. */
  find(post: Post): Promise<string | null>;
}

export type SimMode = 'ok' | 'fail' | 'uncertain';

export class SimulatedPublisher implements Publisher {
  mode: SimMode = 'ok';
  count = 0;
  #done = new Map<string, string>();

  async publish(post: Post): Promise<string> {
    if (this.mode === 'fail') throw new Error('Falha simulada do Instagram.');
    this.count++;
    const ref = `teste-${post.id}`;
    this.#done.set(post.id, ref);
    if (this.mode === 'uncertain') throw new UncertainError('Sem resposta do Instagram (simulado).');
    return ref;
  }

  async find(post: Post): Promise<string | null> {
    if (this.mode === 'uncertain') throw new Error('Sem resposta do Instagram (simulado).');
    return this.#done.get(post.id) ?? null;
  }
}
