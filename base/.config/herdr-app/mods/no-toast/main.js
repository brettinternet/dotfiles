import { View, div } from "gpui-kit";
import { closeOverlay, props } from "herdr";

export default class NoToast extends View {
  dismiss(p) {
    if (this.closed) return;
    const overlay = p?.overlay ?? props()?.overlay;
    if (overlay) {
      this.closed = true;
      closeOverlay(overlay);
    }
  }

  init(p) {
    this.dismiss(p);
  }

  render() {
    this.dismiss();
    return div();
  }
}
