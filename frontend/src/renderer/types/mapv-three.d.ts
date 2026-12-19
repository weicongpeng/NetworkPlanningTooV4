declare module '@baidumap/mapv-three' {
  // SDK package.json 的 exports 未声明 types 条件，官方 d.ts 已随包提供；
  // 这里显式声明为任意模块，避免 TS7016（引擎实例在业务侧按 any 使用）。
  const mapvthree: any
  export = mapvthree
}
