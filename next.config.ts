import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // 关闭开发模式下左下角的 Next.js 开发工具指示器
  devIndicators: false,
  // 产出 .next/standalone，Docker 运行时镜像只带必要文件。
  // 本地 `npm run dev` / `npm start` 不受影响。
  output: "standalone",
};

export default nextConfig;
