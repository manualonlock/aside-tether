import { useState } from 'preact/hooks';

export function PairScreen({ error, onPair }: { error?: string; onPair: (token: string) => void }) {
  const [token, setToken] = useState('');
  return (
    <main class="pair">
      <img src="/icon.svg" alt="" width={56} height={56} />
      <h1>Pair with your laptop</h1>
      <p>
        Run <code>npm run pair</code> on the laptop and scan the QR code. Or paste the token from <code>~/.aside-tether/token</code> (or <code>TETHER_TOKEN</code> in <code>.env</code>, if set).
      </p>
      {error && <p class="err">{error}</p>}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (token.trim()) onPair(token.trim());
        }}
      >
        <input value={token} onInput={(e) => setToken((e.target as HTMLInputElement).value)} placeholder="Token" autocapitalize="off" autocomplete="off" spellcheck={false} />
        <button class="pill" type="submit">
          Connect
        </button>
      </form>
    </main>
  );
}
