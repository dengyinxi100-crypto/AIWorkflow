import { useEffect, useState } from "react";
import { BrandGlyph } from "./BrandGlyph";

/**
 * 自绘标题栏：整条可拖拽，右上角放最小化 / 最大化 / 关闭。
 * 样式与界面同一套深色设计语言，不依赖系统标题栏与菜单栏。
 */
export function TitleBar() {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    let alive = true;
    void window.aiWorkflow.window
      .getState()
      .then((state) => {
        if (alive) setMaximized(state.maximized);
      })
      .catch(() => setMaximized(false));

    const off = window.aiWorkflow.window.onStateChange((state) => setMaximized(state.maximized));
    return () => {
      alive = false;
      off();
    };
  }, []);

  return (
    <header className="titlebar">
      <div className="titlebar-drag">
        <span className="titlebar-mark" aria-hidden="true">
          <BrandGlyph />
        </span>
        <span className="titlebar-title">AIWorkflow · 控制舱</span>
      </div>

      <div className="titlebar-controls">
        <button
          type="button"
          className="titlebar-button"
          aria-label="最小化"
          title="最小化"
          onClick={() => void window.aiWorkflow.window.minimize()}
        >
          <svg viewBox="0 0 12 12" aria-hidden="true">
            <path d="M2 6h8" />
          </svg>
        </button>
        <button
          type="button"
          className="titlebar-button"
          aria-label={maximized ? "还原" : "最大化"}
          title={maximized ? "还原" : "最大化"}
          onClick={() => void window.aiWorkflow.window.toggleMaximize()}
        >
          <svg viewBox="0 0 12 12" aria-hidden="true">
            {maximized ? (
              <>
                <path d="M4 2.5h5.5V8" />
                <rect x="2.5" y="4" width="5.5" height="5.5" />
              </>
            ) : (
              <rect x="2.5" y="2.5" width="7" height="7" />
            )}
          </svg>
        </button>
        <button
          type="button"
          className="titlebar-button is-close"
          aria-label="关闭"
          title="关闭"
          onClick={() => void window.aiWorkflow.window.close()}
        >
          <svg viewBox="0 0 12 12" aria-hidden="true">
            <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" />
          </svg>
        </button>
      </div>
    </header>
  );
}
