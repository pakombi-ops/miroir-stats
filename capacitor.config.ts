import { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.miroirstats.app',
  appName: 'MiroirStats',
  webDir: 'out',
  server: {
    url: 'https://miroir-stats-418c.vercel.app',
    // HTTPS uniquement : le trafic en clair (HTTP) est interdit dans le WebView.
    cleartext: false
  },
  plugins: {
    App: {
      launchUrl: 'miroirstats://'
    }
  }
};

export default config;
