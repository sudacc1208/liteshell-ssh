type Renderer = { dispose(): void };

/** 保留最近使用的渲染器，限制单个窗口占用的 GPU 上下文数 */
export class TerminalRendererPool<T extends object> {
  private readonly renderers = new Map<T, Renderer>();
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  get full() {
    return this.renderers.size >= this.limit;
  }

  reuse(terminal: T) {
    const renderer = this.renderers.get(terminal);
    if (!renderer) return false;
    this.renderers.delete(terminal);
    this.renderers.set(terminal, renderer);
    return true;
  }

  add(terminal: T, renderer: Renderer) {
    this.release(terminal);
    if (this.full) {
      const oldest = this.renderers.keys().next();
      if (!oldest.done) this.release(oldest.value);
    }
    this.renderers.set(terminal, renderer);
  }

  // 淘汰、比例不匹配或上下文丢失时，由 xterm 恢复 DOM 渲染
  release(terminal: T) {
    const renderer = this.renderers.get(terminal);
    this.renderers.delete(terminal);
    renderer?.dispose();
  }

  // 关闭时由 terminal.dispose() 统一释放插件，不再重建 DOM 渲染器
  forget(terminal: T) {
    this.renderers.delete(terminal);
  }
}
