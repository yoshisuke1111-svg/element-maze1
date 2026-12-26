# 神社VR 開発室
Render の独立 Web Service。Node 22 以上、依存パッケージなし。
- Deploy branch: shrine-dev-studio
- Read only: main
- Edit: shrine-dev-sandbox の shrine-vr/dev-test/ のみ（本番に反映されない）
- Build: node --check developer-studio/server.cjs && node developer-studio/test.cjs
- Start: node developer-studio/server.cjs
- Health: /healthz
- 設定: Renderのこのサービスだけに STUDIO_PASSWORD（12文字以上の固有パスワード）、GITHUB_TOKEN（対象リポジトリのみ Contents: Read and write の fine-grained PAT）を設定。秘密値はGitHubやチャットに貼らない。
- GitHubのAPIトークンはサーバー側だけで使用。ログインは期限つきセッションとCSRF対策。パスワードは共有しない。
- 各更新は単一Gitコミット。ブランチ更新は非強制。JavaScript・JSON・HTML内の対応スクリプトのみ構文検証し、実行しない。
- 既存機能は未分割。テストフォルダの追加コードはゲームに自動ロードされない。実ゲームへの反映は別段階で明示的に設計・承認する。
