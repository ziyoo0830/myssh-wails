import React, { useRef, useState } from 'react';
import { bindPaneSession, closePane, setSplitSizes } from '../store.js';
import TerminalPane from './TerminalPane.jsx';
import Welcome from './Welcome.jsx';
import Icon from './Icon.jsx';

function requestTerminalFit() {
  if (typeof window === 'undefined') return;
  // Let React commit the new flex sizes before asking xterm to refit. The
  // terminals' ResizeObservers normally handle this too, but the explicit
  // resize event guarantees a fit after the drag ends.
  requestAnimationFrame(() => {
    window.dispatchEvent(new Event('resize'));
  });
}

function Leaf({ tab, node, tabActive }) {
  const pane = tab.panes.find((p) => p.id === node.paneId);
  if (!pane) return null;
  // 空窗格：先显示欢迎页，选好会话再连
  if (!pane.session) {
    return (
      <div className="pane pane-empty">
        <button
          type="button"
          className="pane-empty-close"
          title="关闭这个窗格"
          aria-label="关闭这个窗格"
          onClick={(event) => {
            event.stopPropagation();
            closePane(pane.id);
          }}
        >
          <Icon name="close" />
        </button>
        <Welcome
          onPick={(session) => bindPaneSession(pane.id, session)}
          onExit={() => closePane(pane.id)}
        />
      </div>
    );
  }
  return <TerminalPane tab={tab} pane={pane} active={tabActive && pane.id === tab.activePaneId} />;
}

function SplitNode({ tab, node, tabActive }) {
  const ref = useRef(null);
  const [dragIndex, setDragIndex] = useState(null);
  const isRow = node.direction === 'row';

  const onDividerDown = (index) => (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = ref.current.getBoundingClientRect();
    const total = isRow ? rect.width : rect.height;
    if (!total) return;
    const start = isRow ? event.clientX : event.clientY;
    const startSizes = [...node.sizes];
    setDragIndex(index);
    const move = (e) => {
      const delta = (((isRow ? e.clientX : e.clientY) - start) / total) * 100;
      const a = Math.max(10, Math.min(90, startSizes[index] + delta));
      const b = startSizes[index] + startSizes[index + 1] - a;
      if (b < 10) return;
      const next = [...startSizes];
      next[index] = a;
      next[index + 1] = b;
      setSplitSizes(tab.id, node.id, next);
    };
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      document.body.style.cursor = '';
      document.body.classList.remove('split-resizing');
      setDragIndex(null);
      requestTerminalFit();
    };
    document.body.style.cursor = isRow ? 'col-resize' : 'row-resize';
    document.body.classList.add('split-resizing');
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };

  const onDividerKeyDown = (index) => (event) => {
    const forward = isRow ? 'ArrowRight' : 'ArrowDown';
    const backward = isRow ? 'ArrowLeft' : 'ArrowUp';
    if (event.key !== forward && event.key !== backward) return;
    event.preventDefault();
    const step = event.shiftKey ? 5 : 2;
    const sizes = [...node.sizes];
    const a = Math.max(10, Math.min(90, sizes[index] + (event.key === forward ? step : -step)));
    const b = sizes[index] + sizes[index + 1] - a;
    if (b < 10) return;
    sizes[index] = a;
    sizes[index + 1] = b;
    setSplitSizes(tab.id, node.id, sizes);
    requestTerminalFit();
  };

  const onDividerDoubleClick = (index) => () => {
    const sizes = [...node.sizes];
    const total = sizes[index] + sizes[index + 1];
    sizes[index] = total / 2;
    sizes[index + 1] = total / 2;
    setSplitSizes(tab.id, node.id, sizes);
    requestTerminalFit();
  };

  return (
    <div ref={ref} className={`split ${isRow ? 'row' : 'column'}`}>
      {node.children.map((child, index) => (
        /*
         * key 必须稳定且唯一：
         *   - 叶子用 paneId（窗格生命周期内不变）
         *   - 分割节点用 split id
         * 这样分裂/关闭窗格时，没变的窗格能复用原来的 DOM 和 React 实例，
         * 不会被卸载重挂载（那会导致终端断开重连）。
         */
        <React.Fragment key={child.type === 'leaf' ? `leaf:${child.paneId}` : `split:${child.id}`}>
          {index > 0 && (
            <div
              className={`split-divider ${isRow ? 'v' : 'h'}${
                dragIndex === index - 1 ? ' dragging' : ''
              }`}
              role="separator"
              aria-orientation={isRow ? 'vertical' : 'horizontal'}
              aria-valuemin={10}
              aria-valuemax={90}
              aria-valuenow={Math.round(node.sizes[index - 1] || 50)}
              aria-label="调整窗格大小"
              title="拖动调整窗格大小（双击均分）"
              tabIndex={0}
              onMouseDown={onDividerDown(index - 1)}
              onKeyDown={onDividerKeyDown(index - 1)}
              onDoubleClick={onDividerDoubleClick(index - 1)}
            />
          )}
          {/*
           * 用 ?? 而不是 ||：flexGrow 是 0 也算有效值，
           * 用 || 会把合法的 0 当成"没有"并换成均分，导致尺寸跳变。
           */}
          <div
            className="split-cell"
            style={{ flexGrow: node.sizes[index] ?? 100 / node.children.length }}
          >
            {child.type === 'leaf' ? (
              <Leaf tab={tab} node={child} tabActive={tabActive} />
            ) : (
              <SplitNode tab={tab} node={child} tabActive={tabActive} />
            )}
          </div>
        </React.Fragment>
      ))}
    </div>
  );
}

/*
 * 窗格树渲染入口。
 *
 * 不要再包一层 div：`.pane` 和 `.split` 都是绝对定位铺满父容器的，
 * 中间插入一个没有 CSS 尺寸的包裹层会让它们失去定位参照 ——
 * 实测终端只剩 640x432、窗格操作栏跑到负坐标。
 *
 * 这里靠 key 让 React 尽量复用已有实例：
 * 叶子用 paneId（窗格生命周期内不变），分割节点用 split id。
 */
export default function SplitView({ tab, node, tabActive }) {
  if (!node) return null;
  if (node.type === 'leaf') {
    return <Leaf key={`leaf:${node.paneId}`} tab={tab} node={node} tabActive={tabActive} />;
  }
  return <SplitNode key={`split:${node.id}`} tab={tab} node={node} tabActive={tabActive} />;
}
