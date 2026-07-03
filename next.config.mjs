/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: {
    serverComponentsExternalPackages: ['pg', 'unpdf', 'mammoth'],
  },
};

export default nextConfig;
