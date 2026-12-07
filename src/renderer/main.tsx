import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { initAppearance } from "./appearance";
import "./styles.css";

// 外部字体以 media=print 引入，避免离线/慢网时阻塞首屏；
// 应用挂载后切回 all，字体到达前先用系统回退字体渲染。
const fontLink = document.querySelector<HTMLLinkElement>('link[data-fonts="deferred"]');
if (fontLink) {
  window.setTimeout(() => {
    fontLink.media = "all";
  }, 0);
}

initAppearance();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
