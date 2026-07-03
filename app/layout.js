import './globals.css';

export const metadata = {
  title: 'JobHunt — free recruiter email finder',
  description:
    'Search free job boards, extract publicly-posted recruiter emails, and prep applications. 100% free stack, bring your own OpenRouter key.',
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
