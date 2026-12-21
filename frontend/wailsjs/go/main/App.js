// 这个文件由 Wails 自动生成，内容会随 app.go 的方法签名变化。
// 这里先放一个占位版本，wails build 时会覆盖它。

export function Connect(host, port, user, password) {
  return window['go']['main']['App']['Connect'](host, port, user, password);
}

export function Disconnect() {
  return window['go']['main']['App']['Disconnect']();
}

export function Write(data) {
  return window['go']['main']['App']['Write'](data);
}

export function Resize(cols, rows) {
  return window['go']['main']['App']['Resize'](cols, rows);
}

export function GetMemoryStats() {
  return window['go']['main']['App']['GetMemoryStats']();
}
