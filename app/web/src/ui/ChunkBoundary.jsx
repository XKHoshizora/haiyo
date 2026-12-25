import { AuthPage } from "./AuthPage.jsx";
import React from "react";
import { Btn } from "./primitives.jsx";

const CHUNK_FAILURE = /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS/i;
/** The rejected dynamic import of a chunk, or its styles, that did not come (as against any other error while rendering). */
export const isChunkLoadError = (error) => error?.name === "ChunkLoadError" || CHUNK_FAILURE.test(String(error?.message ?? ""));

/**
 * Catches an error under the lazy application chunk instead of leaving a blank page: a failed chunk load (a line that dropped, a stale tab
 * after a deploy) says that it did not open, in the words of the page's own opening (index.html), and the page loads itself again once that
 * helps (staleChunk.js); any other error says something went wrong. Both offer a reload.
 * Under a smaller lazy part (the Markdown renderer) it shows `fallback` instead, until `resetKey` changes (a new text
 * is tried again).
 */
export class ChunkBoundary extends React.Component {
  state = { failed: false, stale: false, resetKey: this.props.resetKey };

  static getDerivedStateFromError(error) {
    return { failed: true, stale: isChunkLoadError(error) };
  }

  static getDerivedStateFromProps(props, state) {
    if (props.resetKey === state.resetKey) return null;
    return { failed: false, stale: false, resetKey: props.resetKey };
  }

  componentDidCatch(error) {
    console.error(error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    if ("fallback" in this.props) return this.props.fallback;
    return (
      <AuthPage>
        <div className="auth-stack">
          <p role="alert">{this.state.stale ? "没能打开，请检查网络后重新加载" : "出了点问题，请重新加载"}</p>
          <Btn variant="primary" onClick={() => (this.props.reload ?? (() => window.location.reload()))()}>重新加载</Btn>
        </div>
      </AuthPage>
    );
  }
}
