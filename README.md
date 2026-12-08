# Tripo3D-STL 変換スタジオ

Tripo3D / Meshy / Hi3D で生成した GLB モデルを、3Dプリント用バイナリSTLと
Chrome AR 用の実寸GLBに変換する Web アプリです。

公開版: https://tripo3-d-stl.vercel.app/

## 機能（3つのタブ）

1. **単体モデル変換 & AR実寸**
   - URL貼り付け（サーバー側プロキシ経由でモデルを自動抽出）、ファイル選択、
     ドラッグ＆ドロップ、ブックマークレット連携（`?url=`）に対応
   - 高さを指定mmに実測スケールしてバイナリSTLを書き出し
   - AR用にメートル単位へ換算した実寸GLBも同時生成
   - 読み込み後にマニホールド検査（穴・非多様体の有無）を実施し、結果を表示
     ※ 本アプリはメッシュの修復・穴埋めは行いません。形式変換とスケールのみです。
     問題が検出された場合はスライサーの自動修復等をご利用ください
   - 推定重量はメッシュの実体積ベースの目安表示
2. **複数GLB結合** — 複数モデルを配置・回転して1つの STL / GLB に合体
3. **猫・動物モーション** — GLBにループアニメーションを付けてGLB書き出し

## 対応形式・デコーダ

- GLB / glTF（Meshopt圧縮、Draco圧縮、KTX2テクスチャに対応）
- Tripo公式APIは使用していません（APIキー不要）

## プロキシについて

`/api/proxy-model` は CORS 回避用のサーバープロキシです。ロジックは
`src/lib/proxyCore.ts` に一元化され、Vercel Function（`api/proxy-model.ts`）と
Vite 開発サーバーの両方から使われます。

- 取得先は対応サイトのドメイン（tripo3d.com / hi3d.ai / meshy.ai 等）のみに制限
- 上流フェッチにはタイムアウト（30秒）とサイズ上限（200MB）を設定

## 開発

```bash
npm install
npm run dev     # http://localhost:3000
npm run build   # 本番ビルド
npm run lint    # 型チェック (tsc --noEmit)
```

## バージョン

アプリのバージョンは `package.json` の `version` と `src/version.ts` の
`APP_VERSION` が単一の管理元です（画面表示は `APP_VERSION` を参照）。
現在のバージョンは **v2.6.1** です。
