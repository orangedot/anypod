/**
 * Anypod Lightweight i18n Engine (EN / DE)
 * Zero-dependency client-side localization with declarative DOM binding.
 */
(function (global) {
  'use strict';

  const STORAGE_KEY = 'anypod_lang';
  const SUPPORTED_LANGS = ['en', 'de', 'fr', 'es', 'it', 'nl', 'sv', 'no', 'da', 'fi', 'pl', 'pt', 'uk', 'ca'];
  const LANG_LABELS = {
    en: 'English',
    de: 'Deutsch',
    fr: 'Français',
    es: 'Español',
    it: 'Italiano',
    nl: 'Nederlands',
    sv: 'Svenska',
    no: 'Norsk',
    da: 'Dansk',
    fi: 'Suomi',
    pl: 'Polski',
    pt: 'Português',
    uk: 'Українська',
    ca: 'Català'
  };

  const DICTIONARIES = {
    en: {
      // Navigation
      'nav.timeline': 'Timeline',
      'nav.feeds': 'Feeds',
      'nav.favorites': 'Favorites',
      'nav.downloads': 'Downloads',
      'nav.discover': 'Discover',
      'nav.settings': 'Settings',
      'nav.back': 'Back',
      'nav.offline': 'Offline',

      // Search / Omnibar
      'search.placeholder': 'Search podcasts, audiobooks, episodes...',
      'search.episodes': 'Search episodes...',
      'search.loaded_episodes': 'Search loaded episodes...',
      'search.favorite_episodes': 'Search favorite episodes...',
      'search.downloaded_episodes': 'Search downloaded episodes...',
      'search.feeds_placeholder': 'Search subscribed podcasts...',
      'search.directory_placeholder': 'Search directory or paste URL...',
      'search.in_podcast': 'Search in {title}...',
      'search.clear': 'Clear search',
      'search.help': 'Omnibar (Cmd/Ctrl+K): Filter your library, search the worldwide podcast directory, or paste any RSS/YouTube URL directly.',

      // Header & Activity
      'activity.idle': 'Idle / Log',
      'activity.busy': '{count} active',
      'activity.title': 'Activity Queue & Log',
      'activity.active_tasks': 'Active Tasks',
      'activity.recent_log': 'Recent Activity Log',
      'activity.none_active': 'No active background tasks.',
      'activity.none_log': 'No recent activity recorded yet.',
      'activity.clear_log': 'Clear Log',
      'activity.refreshed_feeds': 'Refreshed {count} feeds',
      'activity.refreshing_feeds': 'Refreshing {count} feeds…',
      'activity.buffering': 'Buffering audio stream…',
      'activity.syncing': 'Syncing with cloud…',
      'activity.downloading': 'Downloading "{title}"…',
      'activity.downloaded': 'Downloaded "{title}"',

      // Shared Episode Preview Modal
      'preview.badge': 'Shared Episode',
      'preview.play': 'Play Preview',
      'preview.follow': 'Follow Podcast',
      'preview.following': '✓ Following',
      'preview.like': 'Like Episode',
      'preview.liked': '♥ Liked',
      'preview.queue': 'Add to Queue',
      'preview.queued': '✓ In Queue',
      'preview.close': 'Close preview',
      'preview.loading': 'Loading shared episode…',
      'preview.error': 'Could not load shared episode.',
      'preview.loading_episodes': 'Loading episodes preview...',
      'preview.fetching_episodes': 'Fetching episodes so you can listen before adding.',
      'preview.error_title': 'Unable to load preview',
      'preview.error_rss': 'Could not fetch RSS feed for this podcast.',
      'preview.retry': 'Retry preview',
      'preview.no_episodes': 'No episodes found for this podcast',

      // Dismissible Info Panels ("Infotafeln")
      'tip.dismiss': 'Dismiss',
      'tip.timeline.title': 'Your Listening Timeline',
      'tip.timeline.body': 'New episodes from your followed podcasts appear here chronologically. Use the search bar (Cmd/Ctrl+K) to filter or paste any RSS/YouTube URL.',
      'tip.discover.title': 'Discover & Subscribe',
      'tip.discover.body': 'Browse curated shows or search worldwide. Follow any podcast to add it to your Timeline—no account required.',
      'tip.audio.title': 'Client-Side Audio Engine',
      'tip.audio.body': 'Silence Skipping and Voice Boost run locally in your browser via Web Audio API—zero server processing.',
      'tip.sync.title': 'Optional Expiring Cloud Sync',
      'tip.sync.body': 'Sync your subscriptions, favorites, and positions across devices. Inactive accounts auto-delete after 90 days.',

      // Bubble Helps
      'help.silence_skip': 'Silence Skipping: Automatically speeds through pauses using real-time RMS audio analysis.',
      'help.voice_boost': 'Voice Boost: Dynamic range compression that levels quiet voices and loud intros.',
      'help.skip_vs_played': 'Skip vs. Mark Played: Skipping preserves your resume position in Continue Listening; Mark Played clears it.',
      'help.offline_cache': 'Offline Cache & Sync: Downloaded episodes are stored locally in your browser CacheStorage for offline playback.',
      'help.reset_tips': 'Reset Help Tips',
      'help.tips_reset_toast': 'All help tips have been restored.',

      // Settings / Language
      'settings.language': 'Language',
      'settings.language_desc': 'Choose your preferred interface language.',
      'settings.lang_en': 'English',
      'settings.lang_de': 'Deutsch',

      // Common actions & toasts
      'toast.added_queue': 'Added to Up Next queue',
      'toast.added_fav': 'Added to Favorites',
      'toast.removed_fav': 'Removed from Favorites',
      'toast.followed': 'Followed "{title}"',
      'toast.lang_changed': 'Language switched to English',

      // Filters, Sort & Cards
      'filter.unplayed': 'Unplayed',
      'filter.played': 'Played',
      'filter.all_episodes': 'All Episodes',
      'sort.newest': 'Latest to oldest',
      'sort.oldest': 'Oldest to newest',
      'sort.recently_favorited': 'Recently favorited',
      'sort.recently_downloaded': 'Recently downloaded',
      'sort.largest_first': 'Largest first',
      'ui.show_all': 'Show all ({count})',
      'ui.show_less': 'Show less',
      'ui.resumes_at': 'resumes at {time}',
      'timeline.continue_heading': 'CONTINUE LISTENING',
      'timeline.heading': 'TIMELINE',
      'fav.search_placeholder': 'Search favorite episodes...',
      'fav.count_singular': '{n} favorite',
      'fav.count_plural': '{n} favorites',
      'fav.count_zero': '0 favorites',

      // Relative dates
      'date.today': 'Today',
      'date.yesterday': 'Yesterday',
      'date.just_now': 'Just now',
      'date.m_ago': '{n}m ago',
      'date.h_ago': '{n}h ago',
      'date.d_ago': '{n}d ago',
      'date.days_ago': '{n} days ago',
      'date.w_ago': '{n}w ago',
      'date.week_ago': '1 week ago',
      'date.weeks_ago': '{n} weeks ago',
      'date.month_ago': '1 month ago',
      'date.months_ago': '{n} months ago',
      'date.year_ago': '1 year ago',
      'date.years_ago': '{n} years ago',

      // Card & Feed actions
      'card.share_podcast': 'Share podcast',
      'card.remove_podcast': 'Remove podcast',
      'card.notes_links': 'Notes & links',
      'card.add_favorites': 'Add to favorites',
      'card.remove_favorites': 'Remove from favorites',
      'card.download_offline': 'Download for offline',
      'card.share_episode': 'Share episode',
      'card.goto_podcast': 'Go to podcast',
      'card.play_all': 'Play All',
      'card.shuffle': 'Shuffle',
      'card.subscribe': 'Subscribe',
      'card.subscribed': 'Subscribed',
      'card.unsubscribe': 'Unsubscribe',
      'card.share': 'Share',
      'card.resume_short': 'Resume {time}',
      'card.play_paren': 'Play ({time})',
      'card.resume_paren': 'Resume ({time})',
      'feed.episodes_count': '{n} episodes',
      'fav.empty': 'No favorite episodes yet. Click the heart icon on any episode to save it here.',
      'dl.empty': 'No episodes downloaded for offline listening yet.',
      'discover.rediscover': 'Rediscover Your Library',
      'discover.from_shows': 'FROM YOUR SHOWS',
      'discover.pick_up': '⏳ Pick up where you left off • Resumes at {time}',
      'notes.analysis_inactive': 'Audio Analysis not active',
      'notes.enable_analysis': 'Enable Audio Classifier or Interactive Transcripts in Experimental Settings →',

      // Favorites & Downloads headers
      'fav.title': 'Favorite Episodes',
      'fav.subtitle': 'Your saved and starred episodes across all podcasts, synced to your account.',
      'fav.subtitle_local': 'Your saved and starred episodes stored locally on this device.',
      'fav.filter_placeholder': 'Filter favorites...',
      'fav.all_podcasts': 'All podcasts',
      'confirm.remove_fav_title': 'Remove from Favorites',
      'confirm.remove_fav_msg': 'Remove "{title}" from your Favorites?',
      'confirm.remove_dl_title': 'Remove Download',
      'confirm.remove_dl_msg': 'Delete the offline download for "{title}"?',
      'dl.title': 'Offline Downloads',
      'dl.subtitle': 'Episodes downloaded to this device for offline playback without internet.',
      'dl.clear_cache': 'Clear Audio Cache',
      'dl.delete_all': 'Delete all',

      // AI Taste Profile & Discover
      'taste.title': 'AI Taste Profile',
      'taste.recalibrate': 'Recalibrate',
      'taste.engine': 'Local AI Taste Engine',
      'taste.vibe.snackable': 'Snackable (<25m)',
      'taste.vibe.deep': 'Deep Dives (40m+)',
      'taste.vibe.expansive': 'Expansive (45m+)',
      'taste.vibe.science': 'Science & Cosmos',
      'taste.vibe.democracy': 'Democracy & Press',
      'taste.vibe.social': 'Human Stories',
      'taste.vibe.entertainment': 'Arts & Culture',
      'taste.vibe.sports': 'Sports & Athletics',
      'taste.vibe.technology': 'Technology & Future',
      'taste.vibe.tech_ai': 'Tech & AI',
      'taste.vibe.history': 'History & Ideas',
      'taste.vibe.audiobooks': 'Audiobooks & Stories',
      'taste.persona.explorer.title': 'Curious Explorer',
      'taste.persona.explorer.desc': 'Welcome to Anypod! We have prepared curated discovery shelves spanning planetary science, democracy & free press, technology, history, and human stories.',
      'taste.persona.tech_dem.title': 'Tech & Democracy Analyst',
      'taste.persona.tech.title': 'Technological Futurist & Systems Strategist',
      'taste.persona.tech.desc': 'Your feeds trace the cutting edge of artificial intelligence, computing architectures, and digital evolution.',
      'taste.persona.dem.title': 'Global Inquirer & Investigative Mind',
      'taste.persona.dem.desc': 'Your library seeks deep journalistic rigor, civics, democratic integrity, and global investigative reporting.',
      'taste.persona.science.title': 'Cosmic Explorer & Empirical Inquirer',
      'taste.persona.science.desc': 'Your library reveals an insatiable appetite for science, astrophysics, and fundamental research.',
      'taste.persona.history.title': 'Historical Scholar & Deep Systems Thinker',
      'taste.persona.history.desc': 'Your listening journeys across civilizational turning points, ancient empires, and timeless ideas.',
      'taste.persona.social.title': 'Humanist & Cultural Inquirer',
      'taste.persona.social.desc': 'You explore human psychology, empathy, and rich narrative storytelling across cultures.',
      'taste.persona.arts.title': 'Cultural Connoisseur & Arts Explorer',
      'taste.persona.arts.desc': 'Your collection embraces great cinema, music, comedy, and artistic discussions.',
      'taste.persona.sports.title': 'Athletic Strategist & Sports Enthusiast',
      'taste.persona.sports.desc': 'Your feeds focus on high performance, analytics, football tactics, and athletic endurance.',
      'taste.persona.polymath.title': 'Scientific Polymath & Inquisitive Mind',
      'taste.persona.polymath.desc': 'Your listening spans fundamental science, exploratory reporting, and thoughtful audio.',
      'taste.stats.subscribed_one': 'Based on {feeds} subscribed show',
      'taste.stats.subscribed_many': 'Based on {feeds} subscribed shows',
      'taste.stats.episodes_suffix': ', {episodes} listened episodes',
      'taste.stats.starter': 'Starter Profile • Calibrates with your listening',
      'discover.library_narrative': 'Curated unplayed gems and in-progress deep cuts from your {n} subscribed shows, aligned with your current listening persona.',
      'discover.welcome_title': 'Your podcasts. No algorithm. No ads. No account required.',
      'discover.welcome_body': 'Anypod is a free, open-source podcast player that respects you. Open it, search any podcast, and start listening — no sign-up wall, no tracking, no data sold. Cloud sync is optional and the data you give us has an expiry date.',
      'discover.onboard_eyebrow': 'cloud library connected',
      'discover.onboard_title': 'Welcome{email} — pick how you want to start',
      'discover.onboard_body': 'Your cloud sync is active, and your library is currently empty. Add a few starter shows, import an OPML file from another app, or explore trending podcasts below.',
      'discover.onboard_starter': 'Add 3 Starter Podcasts',
      'discover.onboard_opml': 'Import OPML',
      'discover.onboard_trending': 'Browse Trending',
      'catalog.shows_count': '{n} shows',
      'catalog.shows_count_default': '50 shows',
      'catalog.search_placeholder': 'filter shows in this category...',
      'catalog.loading': 'Loading...',
      'catalog.loading_shows': 'Loading {title} shows...',
      'catalog.load_error': 'Unable to load catalog shows.',
      'catalog.empty_filter': 'No shows found matching your filter.',
      'discover.opml_title': 'Import OPML File',
      'discover.opml_subtitle': 'Bring your subscriptions from Apple Podcasts, Pocket Casts, or AntennaPod',
      // Discover
      'discover.cat_all': 'All',
      'discover.cat_podcasts': 'Podcasts',
      'discover.cat_audiobooks': 'Audiobooks',
      'discover.cat_youtube': 'YouTube',
      'discover.cat_ytmusic': 'YT Music',
      'discover.search_placeholder': 'search podcasts, audiobooks, youtube, or paste url...',
      'discover.search_btn': 'search / add',
      'discover.search_only_btn': 'Search',
      'discover.add_feed_btn': 'Add Feed',
      'discover.added_btn': '✓ Added',
      'discover.eps_short': '{n} eps',
      'discover.show_label': 'Show',
      'discover.from_shows_pill': 'From Your Shows',
      'discover.hot_shows': 'Popular on Anypod',
      'discover.new_to_you': 'New To You ({n})',
      'discover.hot_shows_desc': 'Popular community picks and recommended shows with 3-episode previews — tap to preview, subscribe, or share.',
      'discover.community_pick': 'Community Pick',
      'discover.see_all_n': 'See all {n}',
      'discover.see_all_discover': 'see all in discover',
      'discover.search_results': 'Search Results ({n})',
      'discover.episodes_arrow': 'Episodes →',
      'discover.recommended_show': 'Recommended Show',
      'discover.adding': 'Adding...',
      'discover.chip_audiobooks': 'Audiobooks',
      'discover.chip_science': 'Science',
      'discover.chip_music': 'Music',
      'discover.chip_climate': 'Climate & Planet',
      'discover.chip_tech': 'Tech & AI',
      'discover.chip_history': 'History',
      'discover.chip_news': 'News',
      'discover.chip_wissen': 'Wissen (DE)',
      'discover.matches_focus': 'Matches your {focus} focus',
      'discover.from_backlog': '✦ From your subscribed library backlog',
      'discover.fav_cut': 'Favorite show cut • High engagement',
      'dl.count_zero': '0 episodes (0 MB)',
      'dl.count_singular': '1 episode ({size})',
      'dl.count_plural': '{n} episodes ({size})',
      'confirm.msg_title': 'Do you want to unsubscribe from "{title}"?',
      'toast.link_copied': 'Link copied to clipboard',
      'toast.podcast_link_copied': 'Podcast link copied to clipboard',
      'toast.no_active_ep': 'No active episode to share',
      'toast.removed_queue': 'Removed from Up Next',
      'toast.explore_to_queue': 'Explore "{title}" to queue episodes',
      'toast.taste_recalibrated': 'AI taste profile recalibrated against your library!',
      'toast.unsupported_link': 'That link type is not supported. Paste a podcast RSS feed link instead.',
      'toast.feed_load_error': 'Could not load feed: {error}',
      'toast.subscribed_episodes': '✓ Subscribed to "{title}" ({n} episodes)!',
      'toast.add_feed_error': 'Error adding feed: {error}',
      'toast.starters_added': 'Added {n} starter podcasts',
      'toast.resuming_sync': 'Resuming episode sync...',
      'toast.syncing_latest': 'Syncing latest episodes...',
      'toast.skipped_talk': 'Skipped talk section',
      'toast.shuffle_on': 'Shuffle mode ON',
      'toast.shuffle_off': 'Shuffle mode OFF',
      'toast.voice_boost_on': 'Voice Boost ON (speech normalization)',
      'toast.voice_boost_off': 'Voice Boost OFF',
      'toast.autoplay_on': 'Autoplay ON ({title})',
      'toast.autoplay_off': 'Autoplay OFF',
      'toast.no_stream_url': 'No active audio stream URL',
      'toast.copied_stream_url': 'Copied active stream URL to clipboard',
      'toast.verbose_on': 'Verbose diagnostic logs ON',
      'toast.verbose_off': 'Verbose diagnostic logs OFF',
      'toast.autoskip_on': 'Auto-skip talk enabled',
      'toast.autoskip_off': 'Auto-skip talk disabled',
      'toast.cloud_restored': 'Cloud sync restored',
      'toast.session_expired': 'Session expired — please sign in again',
      'toast.cloud_offline': 'Still unable to reach cloud sync — listening offline',
      'discover.import_opml': 'Import OPML File',
      'discover.hot_chip': 'Hot',
      'discover.new_show': 'New Show',
      'discover.click_explore': 'Click card to explore episodes',
      'discover.cat_title_audiobooks': 'Audiobooks & Stories',
      'discover.cat_title_science': 'Science & Cosmos',
      'discover.cat_title_democracy': 'Democracy & Free Press',
      'discover.cat_title_social': 'Social & Human Stories',
      'discover.cat_title_entertainment': 'Entertainment & Culture',
      'discover.cat_title_sports': 'Sports & Athletics',
      'discover.cat_title_technology': 'Technology & Future',
      'discover.cat_title_history': 'History & Ideas',

      // Header & Account
      'account.guest': 'guest mode',
      'account.logged_in': 'logged in',
      'account.login': 'log in',
      'account.sign_out': 'sign out',
      'account.resync': 're-sync',

      // Sort Dropdowns
      'sort.title_asc': 'Title (A to Z)',
      'sort.title_desc': 'Title (Z to A)',
      'sort.podcast_asc': 'Podcast name',
      'sort.duration_asc': 'Shortest first',
      'sort.duration_desc': 'Longest first',
      'feeds_sort.recent': 'recently played',
      'feeds_sort.newest': 'new episodes first',
      'feeds_sort.added_desc': 'recently added',
      'feeds_sort.type': 'type (podcast / audiobook)',
      'feeds_sort.unplayed': 'most unplayed',
      'feeds_sort.added_asc': 'oldest added',
      'feeds_sort.name_asc': 'name (a to z)',
      'feeds_sort.name_desc': 'name (z to a)',
      'feed.unplayed_count': '{unplayed} unplayed • {total} episodes',
      'player.shuffle_on': 'Shuffle Playback (ON)',
      'player.shuffle_off': 'Shuffle Playback (OFF)',

      // Settings Panel
      'settings.install_title': 'Install on Device',
      'settings.install_desc': 'Add Anypod to your home screen or desktop for offline listening, lock screen controls, and faster loading.',
      'settings.install_btn': 'Install App',
      'settings.appearance_title': 'Appearance',
      'settings.appearance_desc': 'Choose interface theme or match your system preferences.',
      'settings.theme_system': 'System',
      'settings.theme_dark': 'Dark',
      'settings.theme_light': 'Light',
      'settings.sync_title': 'Cloud Sync Status',
      'settings.sync_guest': 'Logged in as guest / local state.',
      'settings.sync_btn': 'Account / Magic Login',
      'settings.opml_title': 'Import / Export Feeds (OPML)',
      'settings.opml_desc': 'Easily transfer subscriptions from Apple Podcasts, Pocket Casts, or AntennaPod using OPML.',
      'settings.opml_import': 'Import OPML File',
      'settings.opml_export': 'Export Subscriptions (OPML)',
      'settings.exp_title': 'Experimental Features',
      'settings.exp_desc': 'Enable audio analysis and visualizer features. These are experimental and may not work with all podcast streams due to CORS restrictions.',
      'settings.exp_classifier': 'Audio Classifier',
      'settings.exp_classifier_desc': 'Detect speech vs. music segments via FFT spectral analysis',
      'settings.exp_transcript_live': 'Live Transcription',
      'settings.exp_transcript_live_desc': 'Speech-to-text as you listen — builds timestamped transcript in real-time (Chrome/Edge/Safari)',
      'settings.exp_jump': 'Speech & Music Player Buttons',
      'settings.exp_jump_desc': 'Display talk & music jump buttons in the player bar',
      'settings.exp_voice_boost': 'Voice Boost Button',
      'settings.exp_voice_boost_desc': 'Display Voice Boost (speech normalization) button in the player bar',
      'settings.exp_transcript': 'Interactive Transcripts',
      'settings.exp_transcript_desc': 'Enable transcript viewer, karaoke auto-scroll, and transcript buttons',
      'settings.diag_title': 'Diagnostics & Live Session Logs',
      'settings.diag_desc': 'Record real-time audio pipeline events, player holds, background transitions, and stream errors. Copy the report with one tap to debug playback issues.',
      'settings.diag_verbose': 'Verbose Player Diagnostic Logs',
      'settings.diag_verbose_desc': 'Record high-frequency buffer, play, and telemetry events (persists when enabled)',
      'settings.diag_copy': 'Copy Diagnostic Report',
      'settings.diag_clear': 'Clear Logs',
      'settings.diag_testbed': 'audio.html Testbed',
      'settings.cache_title': 'Cache & Storage Management',
      'settings.cache_desc': 'Reload app bundle & update cache without losing your account login or subscriptions.',
      'settings.cache_refresh': 'Refresh All Feeds & Metadata',
      'settings.cache_reload': 'Reload App & Update Cache',
      'settings.cache_reset': 'Reset All Local Storage',
      'settings.delete_title': 'Delete Cloud Account',
      'settings.delete_desc': 'Permanently wipe your account email, synced subscriptions, playback history, and cloud sessions from the database.',
      'settings.delete_btn': 'Delete Account & Wipe Cloud Data',
      'settings.studio_title': 'Anypod Studio (Podcast Hosting)',
      'settings.studio_desc': 'Host your podcast on Cloudflare R2 with zero egress fees, Podcasting 2.0 RSS feeds, and automated Web Audio chapters.',
      'settings.studio_btn': 'Open Creator Studio',
      'settings.oss_title': 'Open Source & Contact',
      'settings.oss_desc': 'Anypod is local-first, privacy-respecting open-source software licensed under the GNU AGPLv3.',
      'settings.oss_github': 'GitHub (Open Source)',
      'settings.oss_issue': 'Report an Issue',

      // Modals
      'auth.title': 'cloud sync (optional)',
      'auth.subtitle': 'listen freely without an account. sign in only if you want to sync your queue and history across devices — zero passwords, zero stress.',
      'auth.email_label': 'your email address',
      'auth.send_link': 'send magic link',
      'auth.continue_guest': 'just continue without account',
      'auth.footnote': 'zero spam. zero passwords. listen freely anytime.',
      'sleep.title': 'sleep timer',
      'sleep.subtitle': 'automatically stop audio playback after specified time:',
      'sleep.end_ep': 'end of episode',
      'sleep.end_queue': 'end of queue',
      'sleep.off': 'turn off timer',
      'sleep.fade': 'gradually fade out volume over last 30s',
      'confirm.title': 'remove from library',
      'confirm.msg': 'do you want to unsubscribe from this podcast?',
      'confirm.cancel': 'cancel',
      'confirm.remove': 'remove',
      'notes.play': 'Play Episode',
      'notes.tab_notes': 'show notes',
      'notes.tab_chapters': 'chapters',
      'notes.tab_transcript': 'transcript',
      'add.title': 'find or add podcast feed',
      'add.nav_topics': 'explore topics',
      'add.nav_search': 'search & results',
      'add.nav_rss': 'direct rss / url',
      'add.explore_title': 'explore by category & topic',
      'add.search_placeholder': 'search podcast name or topic...',
      'add.search_btn': 'search',
      'add.rss_label': 'or paste direct rss feed url',
      'add.rss_btn': 'add url',
      'queue.now_playing': 'now playing',
      'queue.up_next': 'Up Next ({n})',
      'queue.clear_all': 'clear all',
      'queue.autoplay_next': 'Autoplay Next',
      'queue.play_now': 'Play Now',
      'queue.remove': 'Remove from Queue',
      'queue.drag_reorder': 'Drag to reorder'
    }
  };

  const listeners = new Set();
  const pendingLoads = {};

  function detectLanguage() {
    try {
      const saved = global.localStorage && global.localStorage.getItem(STORAGE_KEY);
      if (saved && SUPPORTED_LANGS.includes(saved)) return saved;
    } catch (_) {}
    const navLang = (global.navigator && (global.navigator.language || global.navigator.userLanguage)) || 'en';
    let primary = String(navLang).toLowerCase().split(/[-_]/)[0];
    if (primary === 'nb' || primary === 'nn') primary = 'no';
    return SUPPORTED_LANGS.includes(primary) ? primary : 'en';
  }

  let currentLang = detectLanguage();

  function loadLocale(lang) {
    if (!SUPPORTED_LANGS.includes(lang)) return Promise.resolve(null);
    if (DICTIONARIES[lang]) return Promise.resolve(DICTIONARIES[lang]);
    if (pendingLoads[lang]) return pendingLoads[lang];
    if (typeof global.fetch !== 'function') return Promise.resolve(null);

    pendingLoads[lang] = global.fetch('/shared/locales/' + lang + '.json')
      .then((res) => (res && res.ok ? res.json() : null))
      .then((dict) => {
        if (dict && typeof dict === 'object') {
          DICTIONARIES[lang] = dict;
          return dict;
        }
        return null;
      })
      .catch(() => null)
      .finally(() => {
        delete pendingLoads[lang];
      });

    return pendingLoads[lang];
  }

  function t(key, vars) {
    const dict = DICTIONARIES[currentLang] || DICTIONARIES.en;
    let str = dict[key] !== undefined ? dict[key] : (DICTIONARIES.en[key] !== undefined ? DICTIONARIES.en[key] : key);
    if (vars && typeof vars === 'object') {
      for (const [k, v] of Object.entries(vars)) {
        str = str.replace(new RegExp('\{' + k + '\}', 'g'), String(v));
      }
    }
    return str;
  }

  function applyI18n(root = global.document) {
    if (!root || !root.querySelectorAll) return;
    root.querySelectorAll('[data-i18n]').forEach((el) => {
      const key = el.getAttribute('data-i18n');
      if (key) el.textContent = t(key);
    });
    root.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      const key = el.getAttribute('data-i18n-placeholder');
      if (key) el.setAttribute('placeholder', t(key));
    });
    root.querySelectorAll('[data-i18n-title]').forEach((el) => {
      const key = el.getAttribute('data-i18n-title');
      if (key) el.setAttribute('title', t(key));
    });
    root.querySelectorAll('[data-i18n-aria-label]').forEach((el) => {
      const key = el.getAttribute('data-i18n-aria-label');
      if (key) el.setAttribute('aria-label', t(key));
    });
    root.querySelectorAll('[data-i18n-help]').forEach((el) => {
      const key = el.getAttribute('data-i18n-help');
      if (key) el.setAttribute('data-help', t(key));
    });
    if (global.document && global.document.documentElement) {
      global.document.documentElement.lang = currentLang;
    }
  }

  function notifyListeners(lang) {
    listeners.forEach((cb) => {
      try { cb(lang); } catch (_) {}
    });
  }

  async function setLanguage(lang) {
    if (!SUPPORTED_LANGS.includes(lang)) return currentLang;
    if (lang === currentLang && DICTIONARIES[lang]) return currentLang;
    if (!DICTIONARIES[lang]) {
      const loaded = await loadLocale(lang);
      if (!loaded) return currentLang;
    }
    currentLang = lang;
    try {
      global.localStorage && global.localStorage.setItem(STORAGE_KEY, lang);
    } catch (_) {}
    applyI18n();
    notifyListeners(lang);
    return currentLang;
  }

  function getLanguage() {
    return currentLang;
  }

  function onLanguageChange(cb) {
    if (typeof cb === 'function') listeners.add(cb);
    return () => listeners.delete(cb);
  }

  const api = {
    t,
    setLanguage,
    getLanguage,
    applyI18n,
    onLanguageChange,
    loadLocale,
    SUPPORTED_LANGS,
    LANG_LABELS,
    DICTIONARIES
  };

  global.AnypodI18n = api;
  global.t = t;

  if (currentLang !== 'en') {
    loadLocale(currentLang).then((dict) => {
      if (dict && currentLang !== 'en') {
        applyI18n();
        notifyListeners(currentLang);
      }
    });
  }

  if (global.document) {
    if (global.document.readyState === 'loading') {
      global.document.addEventListener('DOMContentLoaded', () => applyI18n());
    } else {
      applyI18n();
    }
  }
})(window);
