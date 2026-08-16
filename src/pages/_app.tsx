import type { AppProps } from 'next/app';
import Head from 'next/head';
import '../styles/globals.css';

export default function App({ Component, pageProps }: AppProps) {
  return (
    <>
      <Head>
        <title>Personal Brain</title>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta
          name="description"
          content="Conversational agent that reasons across Gmail, Drive and Slack in a single answer."
        />
      </Head>
      <Component {...pageProps} />
    </>
  );
}
