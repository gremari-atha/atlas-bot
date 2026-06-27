export type EventHandler<T = unknown> = (data: T) => void | Promise<void>;
