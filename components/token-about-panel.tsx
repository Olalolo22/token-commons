import { Badge } from "./ui";
import { isoDate, retrievedLabel } from "@/lib/format";
import {
  formatGenesisDate,
  formatProfileDate,
  formatProfileRank,
  formatProfileSupply,
  formatProfileUsd,
  NOT_PUBLISHED_LABEL,
  type TokenProfileView,
} from "@/lib/token-profile";

/**
 * About panel for the token page (PRODUCT §8 layer 1, §9 #3, §10 #2, §11; #15).
 *
 * Renders strictly cached provider profile data — never fetches on page view,
 * never renders provider text as HTML, and explicitly labels null fields as
 * "not published by the provider" rather than blank or zero.
 */
export function TokenAboutPanel({
  profile,
  symbol,
}: {
  profile: TokenProfileView | null;
  symbol: string;
}) {
  if (!profile) {
    return (
      <section className="card flex flex-col gap-2 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-[13px] font-semibold text-ink-100">About {symbol}</h2>
          <Badge>profile unavailable</Badge>
        </div>
        <p className="text-[12px] leading-relaxed text-ink-400">
          Cached profile metadata has not been refreshed for {symbol} yet. Profiles are populated
          out-of-band so page views never fetch provider metadata on demand.
        </p>
      </section>
    );
  }

  const athLabel =
    profile.athUsd === null
      ? NOT_PUBLISHED_LABEL
      : `${formatProfileUsd(profile.athUsd)} · ${formatProfileDate(profile.athDate)}`;

  const atlLabel =
    profile.atlUsd === null
      ? NOT_PUBLISHED_LABEL
      : `${formatProfileUsd(profile.atlUsd)} · ${formatProfileDate(profile.atlDate)}`;

  const links: Array<{ label: string; href: string }> = [
    ...profile.links.homepage.map((href, idx) => ({
      label: idx === 0 ? "Website" : `Website ${idx + 1}`,
      href,
    })),
    ...(profile.links.twitterUrl && profile.links.twitterHandle
      ? [{ label: `@${profile.links.twitterHandle}`, href: profile.links.twitterUrl }]
      : []),
    ...profile.links.explorers.map((href, idx) => ({
      label: idx === 0 ? "Explorer" : `Explorer ${idx + 1}`,
      href,
    })),
    ...profile.links.chat.map((href, idx) => ({
      label: idx === 0 ? "Community" : `Community ${idx + 1}`,
      href,
    })),
  ];

  return (
    <section className="card flex flex-col gap-4 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-[13px] font-semibold text-ink-100">About {symbol}</h2>
        <span className="tnum text-[11px] text-ink-500">
          {profile.provider} · retrieved {retrievedLabel(profile.retrievedAt)}
          {profile.observedAt ? ` · updated ${isoDate(profile.observedAt)}` : ""}
        </span>
      </div>

      {profile.descriptionPreview ? (
        <p className="whitespace-pre-line text-[12.5px] leading-relaxed text-ink-300">
          {profile.descriptionPreview}
          {profile.descriptionTruncated && profile.links.coingeckoUrl ? (
            <>
              {" "}
              <a
                href={profile.links.coingeckoUrl}
                target="_blank"
                rel="noreferrer noopener"
                className="text-violet-400 underline decoration-violet-500/40 underline-offset-2 hover:text-violet-300"
              >
                read more at CoinGecko ↗
              </a>
            </>
          ) : null}
        </p>
      ) : (
        <p className="text-[12px] text-ink-500">Description: {NOT_PUBLISHED_LABEL}.</p>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-1 text-[10.5px] uppercase tracking-wider text-ink-400">Categories</span>
        {profile.categories.length > 0 ? (
          profile.categories.map((cat) => <Badge key={cat}>{cat}</Badge>)
        ) : (
          <span className="text-[11.5px] text-ink-500">{NOT_PUBLISHED_LABEL}</span>
        )}
      </div>

      <div className="grid grid-cols-2 gap-x-6 gap-y-3 border-t border-ink-800/80 pt-4 sm:grid-cols-3 lg:grid-cols-4">
        <ProfileFact label="Genesis date" value={formatGenesisDate(profile.genesisDate)} muted={profile.genesisDate === null} />
        <ProfileFact label="Market cap rank" value={formatProfileRank(profile.marketCapRank)} muted={profile.marketCapRank === null} />
        <ProfileFact label="All-time high" value={athLabel} muted={profile.athUsd === null} />
        <ProfileFact label="All-time low" value={atlLabel} muted={profile.atlUsd === null} />
        <ProfileFact label="Circulating supply" value={formatProfileSupply(profile.circulatingSupply)} muted={profile.circulatingSupply === null} />
        <ProfileFact label="Total supply" value={formatProfileSupply(profile.totalSupply)} muted={profile.totalSupply === null} />
        <ProfileFact label="Max supply" value={formatProfileSupply(profile.maxSupply)} muted={profile.maxSupply === null} />
        <ProfileFact
          label="Watchlists"
          value={
            profile.watchlistUsers === null
              ? NOT_PUBLISHED_LABEL
              : profile.watchlistUsers.toLocaleString("en-US")
          }
          muted={profile.watchlistUsers === null}
        />
      </div>

      {links.length > 0 || profile.links.coingeckoUrl ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-ink-800/80 pt-3 text-[11.5px]">
          <span className="text-[10.5px] uppercase tracking-wider text-ink-400">Links</span>
          {links.map((l) => (
            <a
              key={`${l.label}:${l.href}`}
              href={l.href}
              target="_blank"
              rel="noreferrer noopener"
              className="text-violet-400 hover:text-violet-300"
            >
              {l.label} ↗
            </a>
          ))}
          {profile.links.coingeckoUrl ? (
            <a
              href={profile.links.coingeckoUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="text-ink-400 hover:text-ink-200"
            >
              CoinGecko ↗
            </a>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function ProfileFact({
  label,
  value,
  muted,
}: {
  label: string;
  value: string;
  muted?: boolean;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-[10.5px] uppercase tracking-wider text-ink-400">{label}</span>
      <span className={`tnum text-[12px] ${muted ? "italic text-ink-500" : "font-medium text-ink-100"}`}>
        {value}
      </span>
    </div>
  );
}
