// Wails 运行时 API 的占位版本，wails build 会生成正式文件。

export function EventsOn(eventName, callback) {
  return window.runtime.EventsOn(eventName, callback);
}

export function EventsOff(eventName) {
  return window.runtime.EventsOff(eventName);
}

export function EventsEmit(eventName, ...data) {
  return window.runtime.EventsEmit(eventName, ...data);
}
