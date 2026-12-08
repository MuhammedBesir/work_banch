import { h } from "../util";

/** Sağ sütun en fazla pencerenin %70'i kadar genişler (AI cevaplarını rahat okumak için). */
export const maxPanel = () => Math.max(480, Math.round(window.innerWidth * 0.7));

/** Sağ sütunun sol kenarındaki genişlik tutamacı: sürükle ya da ←/→. */
export function columnResizer(resize: (w: number) => void): HTMLElement {
  const handle = h("div", {
    class: "cm-panel__resize", role: "separator", "aria-orientation": "vertical", "aria-label": "Panel genişliği", tabindex: "0",
    "aria-valuemin": "280", "aria-valuemax": String(maxPanel()), "aria-valuenow": "340",
  });
  const column = () => handle.parentElement ?? handle;
  const set = (w: number) => {
    const v = Math.min(maxPanel(), Math.max(280, Math.round(w)));
    handle.setAttribute("aria-valuemax", String(maxPanel()));
    handle.setAttribute("aria-valuenow", String(v));
    resize(v);
  };
  let startX = 0;
  let startW = 0;
  const move = (e: PointerEvent) => set(startW + (startX - e.clientX));
  const up = () => {
    handle.classList.remove("is-drag");
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
  };
  handle.addEventListener("pointerdown", (e) => {
    startX = e.clientX;
    startW = column().getBoundingClientRect().width;
    handle.classList.add("is-drag");
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  });
  handle.addEventListener("keydown", (e) => {
    const w = column().getBoundingClientRect().width;
    if (e.key === "ArrowLeft") set(w + 16);
    else if (e.key === "ArrowRight") set(w - 16);
    else return;
    e.preventDefault();
  });
  return handle;
}
