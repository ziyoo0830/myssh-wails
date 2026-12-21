import React, { Suspense, lazy } from 'react';

/**
 * 懒加载对话框包装器。
 *
 * 为什么需要：这些对话框（设置、SFTP、关于……）用户平时根本不打开，
 * 但它们被打进主 bundle，启动时就要解析和实例化所有模块。
 * 用 React.lazy 把它们切成独立 chunk，只在真正打开时才加载。
 *
 * 权衡：第一次打开某个对话框会多一次本地文件读取（几毫秒），
 * 换来启动时少解析几万行代码。
 */

/** 给 lazy() 一个统一的 loading 占位，避免打开时闪一下空白 */
function DialogFallback() {
  return (
    <div className="overlay">
      <div className="dialog" style={{ minWidth: 320 }}>
        <div className="dialog-body" style={{ padding: '24px 20px', textAlign: 'center', opacity: 0.6 }}>
          正在打开…
        </div>
      </div>
    </div>
  );
}

/**
 * 把一个组件路径变成懒加载组件。
 * @param {() => Promise<any>} factory 返回 import() 的函数
 * @param {string} exportName 具名导出名；不传则用 default
 */
export function lazyDialog(factory, exportName) {
  const Lazy = lazy(async () => {
    const mod = await factory();
    const Comp = exportName ? mod[exportName] : mod.default;
    return { default: Comp };
  });
  const Wrapped = (props) => (
    <Suspense fallback={<DialogFallback />}>
      <Lazy {...props} />
    </Suspense>
  );
  Wrapped.displayName = `LazyDialog(${exportName || 'default'})`;
  return Wrapped;
}

export { DialogFallback };
