export type MessageDialogKind = "info" | "warning" | "error";

export type MessageDialogOptions = {
  title: string;
  message: string;
  kind?: MessageDialogKind;
};

export type PromptDialogOptions = {
  title: string;
  message: string;
  defaultValue?: string;
};

export type MessageDialogRequest =
  | ({ id: number; type: "confirm" | "alert" } & MessageDialogOptions & { kind: MessageDialogKind })
  | ({ id: number; type: "prompt" } & PromptDialogOptions);

export type MessageDialogSnapshot = {
  active: MessageDialogRequest | null;
  pendingCount: number;
};

type MessageDialogRequestDraft =
  | ({ type: "confirm" | "alert" } & MessageDialogOptions & { kind: MessageDialogKind })
  | ({ type: "prompt" } & PromptDialogOptions);

type QueueItem = {
  request: MessageDialogRequest;
  resolve: (value: boolean | string | null | undefined) => void;
};

/** 管理当前 WebView 内按顺序显示的消息弹窗 */
export class MessageDialogQueue {
  private active: QueueItem | null = null;
  private readonly pending: QueueItem[] = [];
  private readonly listeners = new Set<() => void>();
  private nextId = 1;
  private snapshot: MessageDialogSnapshot = { active: null, pendingCount: 0 };

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = () => this.snapshot;

  readonly confirm = (options: MessageDialogOptions): Promise<boolean> => this.enqueue<boolean>({
    type: "confirm",
    ...options,
    kind: options.kind ?? "info",
  });

  readonly alert = (options: MessageDialogOptions): Promise<void> => this.enqueue<void>({
    type: "alert",
    ...options,
    kind: options.kind ?? "info",
  });

  readonly prompt = (options: PromptDialogOptions): Promise<string | null> => this.enqueue<string | null>({
    type: "prompt",
    ...options,
  });

  readonly confirmActive = () => {
    if (this.active?.request.type === "confirm") this.finish(true);
  };

  readonly submitPrompt = (value: string) => {
    if (this.active?.request.type === "prompt") this.finish(value);
  };

  readonly dismissActive = () => {
    if (!this.active) return;
    const value = this.active.request.type === "confirm"
      ? false
      : this.active.request.type === "prompt" ? null : undefined;
    this.finish(value);
  };

  private enqueue<T>(draft: MessageDialogRequestDraft): Promise<T> {
    return new Promise<T>((resolve) => {
      const item: QueueItem = {
        request: { ...draft, id: this.nextId++ } as MessageDialogRequest,
        resolve: (value) => resolve(value as T),
      };
      if (this.active) this.pending.push(item);
      else this.active = item;
      this.publish();
    });
  }

  private finish(value: boolean | string | null | undefined) {
    const completed = this.active;
    if (!completed) return;
    this.active = this.pending.shift() ?? null;
    this.publish();
    completed.resolve(value);
  }

  private publish() {
    this.snapshot = {
      active: this.active?.request ?? null,
      pendingCount: this.pending.length,
    };
    for (const listener of this.listeners) listener();
  }
}

export function getPromptInitialValue(request: MessageDialogRequest): string {
  return request.type === "prompt" ? request.defaultValue ?? "" : "";
}
