/**
 * Anypod Lightweight i18n Engine (EN / DE)
 * Zero-dependency client-side localization with declarative DOM binding.
 */
(function (global) {
  'use strict';

  const STORAGE_KEY = 'anypod_lang';
  const SUPPORTED_LANGS = ['en', 'de'];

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
      'search.clear': 'Clear search',
      'search.help': 'Omnibar (Cmd+K): Filter your library, search the worldwide podcast directory, or paste any RSS/YouTube URL directly.',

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

      // Dismissible Info Panels ("Infotafeln")
      'tip.dismiss': 'Dismiss',
      'tip.timeline.title': 'Your Listening Timeline',
      'tip.timeline.body': 'New episodes from your followed podcasts appear here chronologically. Use the search bar (Cmd+K) to filter or paste any RSS/YouTube URL.',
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
      'ui.show_all': 'Show all ({count})',
      'ui.resumes_at': 'resumes at {time}',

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
      'dl.title': 'Offline Downloads',
      'dl.subtitle': 'Episodes downloaded to this device for offline playback without internet.',
      'dl.clear_cache': 'Clear Audio Cache',

      // AI Taste Profile & Discover
      'taste.title': 'AI Taste Profile',
      'taste.recalibrate': 'Recalibrate',
      'taste.engine': 'Local AI Taste Engine',
      // Discover
      'discover.cat_all': 'All',
      'discover.cat_podcasts': 'Podcasts',
      'discover.cat_audiobooks': 'Audiobooks',
      'discover.cat_youtube': 'YouTube',
      'discover.cat_ytmusic': 'YT Music',
      'discover.search_placeholder': 'search podcasts, audiobooks, youtube, or paste url...',
      'discover.search_btn': 'search / add',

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
      'settings.install_title': 'install on device',
      'settings.install_desc': 'add anypod to your home screen or desktop for offline listening, lock screen controls, and faster loading.',
      'settings.install_btn': 'install app',
      'settings.appearance_title': 'appearance',
      'settings.appearance_desc': 'choose interface theme or match your system preferences.',
      'settings.theme_system': 'system',
      'settings.theme_dark': 'dark',
      'settings.theme_light': 'light',
      'settings.sync_title': 'cloud sync status',
      'settings.sync_guest': 'logged in as guest / local state.',
      'settings.sync_btn': 'account / magic login',
      'settings.opml_title': 'import / export feeds (opml)',
      'settings.opml_desc': 'easily transfer subscriptions from apple podcasts, pocket casts, or antennapod using opml.',
      'settings.opml_import': 'import opml file',
      'settings.opml_export': 'export subscriptions (opml)',
      'settings.exp_title': 'experimental features',
      'settings.exp_desc': 'enable audio analysis and visualizer features. these are experimental and may not work with all podcast streams due to cors restrictions.',
      'settings.exp_classifier': 'audio classifier',
      'settings.exp_classifier_desc': 'detect speech vs. music segments via FFT spectral analysis',
      'settings.exp_transcript_live': 'live transcription',
      'settings.exp_transcript_live_desc': 'speech-to-text as you listen — builds timestamped transcript in real-time (Chrome/Edge/Safari)',
      'settings.exp_jump': 'speech & music player buttons',
      'settings.exp_jump_desc': 'display talk & music jump buttons in the player bar',
      'settings.exp_voice_boost': 'voice boost button',
      'settings.exp_voice_boost_desc': 'display voice boost (speech normalization) button in the player bar',
      'settings.exp_transcript': 'interactive transcripts',
      'settings.exp_transcript_desc': 'enable transcript viewer, karaoke auto-scroll, and transcript buttons',
      'settings.diag_title': 'diagnostics & live session logs',
      'settings.diag_desc': 'record real-time audio pipeline events, player holds, background transitions, and stream errors. copy the report with one tap to debug playback issues.',
      'settings.diag_verbose': 'verbose player diagnostic logs',
      'settings.diag_verbose_desc': 'record high-frequency buffer, play, and telemetry events (persists when enabled)',
      'settings.diag_copy': 'copy diagnostic report',
      'settings.diag_clear': 'clear logs',
      'settings.diag_testbed': 'audio.html testbed',
      'settings.cache_title': 'cache & storage management',
      'settings.cache_desc': 'reload app bundle & update cache without losing your account login or subscriptions.',
      'settings.cache_refresh': 'refresh all feeds & metadata',
      'settings.cache_reload': 'reload app & update cache',
      'settings.cache_reset': 'reset all local storage',
      'settings.delete_title': 'delete cloud account',
      'settings.delete_desc': 'permanently wipe your account email, synced subscriptions, playback history, and cloud sessions from the database.',
      'settings.delete_btn': 'delete account & wipe cloud data',
      'settings.studio_title': 'anypod studio (podcast hosting)',
      'settings.studio_desc': 'host your podcast on cloudflare r2 with zero egress fees, podcasting 2.0 rss feeds, and automated web audio chapters.',
      'settings.studio_btn': 'Open Creator Studio',
      'settings.oss_title': 'open source & contact',
      'settings.oss_desc': 'anypod is local-first, privacy-respecting open-source software licensed under the gnu agplv3.',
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
      'add.rss_btn': 'add url'
    },
    de: {
      // Navigation
      'nav.timeline': 'Timeline',
      'nav.feeds': 'Abos',
      'nav.favorites': 'Favoriten',
      'nav.downloads': 'Downloads',
      'nav.discover': 'Entdecken',
      'nav.settings': 'Einstellungen',
      'nav.back': 'Zurück',
      'nav.offline': 'Offline',

      // Search / Omnibar
      'search.placeholder': 'Podcasts, Hörbücher, Episoden suchen...',
      'search.episodes': 'Episoden suchen...',
      'search.loaded_episodes': 'Geladene Episoden suchen...',
      'search.favorite_episodes': 'Lieblingsepisoden suchen...',
      'search.downloaded_episodes': 'Heruntergeladene Episoden suchen...',
      'search.clear': 'Suche leeren',
      'search.help': 'Omnibar (Cmd+K): Eigene Bibliothek filtern, weltweites Verzeichnis durchsuchen oder RSS-/YouTube-URL direkt einfügen.',

      // Header & Activity
      'activity.idle': 'Bereit / Log',
      'activity.busy': '{count} aktiv',
      'activity.title': 'Aktivitäts-Warteschlange & Log',
      'activity.active_tasks': 'Laufende Aufgaben',
      'activity.recent_log': 'Letzte Aktivitäten',
      'activity.none_active': 'Keine aktiven Hintergrundaufgaben.',
      'activity.none_log': 'Noch keine Aktivitäten protokolliert.',
      'activity.clear_log': 'Log leeren',
      'activity.refreshed_feeds': '{count} Feeds aktualisiert',
      'activity.refreshing_feeds': 'Aktualisiere {count} Feeds…',
      'activity.buffering': 'Puffere Audiostream…',
      'activity.syncing': 'Synchronisiere mit Cloud…',
      'activity.downloading': 'Lade „{title}“…',
      'activity.downloaded': '„{title}“ heruntergeladen',

      // Shared Episode Preview Modal
      'preview.badge': 'Geteilte Episode',
      'preview.play': 'Vorschau abspielen',
      'preview.follow': 'Podcast abonnieren',
      'preview.following': '✓ Abonniert',
      'preview.like': 'Episode liken',
      'preview.liked': '♥ Geliked',
      'preview.queue': 'In Warteschlange',
      'preview.queued': '✓ In Warteschlange',
      'preview.close': 'Vorschau schließen',
      'preview.loading': 'Lade geteilte Episode…',
      'preview.error': 'Geteilte Episode konnte nicht geladen werden.',

      // Dismissible Info Panels ("Infotafeln")
      'tip.dismiss': 'Ausblenden',
      'tip.timeline.title': 'Deine Hör-Timeline',
      'tip.timeline.body': 'Neue Episoden deiner abonnierten Podcasts erscheinen hier chronologisch. Nutze die Suche (Cmd+K) zum Filtern oder für RSS-/YouTube-URLs.',
      'tip.discover.title': 'Entdecken & Abonnieren',
      'tip.discover.body': 'Durchstöbere kuratierte Shows oder suche weltweit. Folge jedem Podcast direkt ohne Konto.',
      'tip.audio.title': 'Lokale Audio-Engine',
      'tip.audio.body': 'Stille-Überspringen und Voice Boost laufen lokal im Browser über die Web Audio API – ohne Server-Verarbeitung.',
      'tip.sync.title': 'Optionaler Cloud-Sync mit Ablaufdatum',
      'tip.sync.body': 'Synchronisiere Abos, Favoriten und Positionen geräteübergreifend. Inaktive Konten werden nach 90 Tagen automatisch gelöscht.',

      // Bubble Helps
      'help.silence_skip': 'Stille überspringen: Beschleunigt Sprechpausen automatisch per Echtzeit-RMS-Analyse.',
      'help.voice_boost': 'Voice Boost: Dynamische Kompression für gleichmäßige Lautstärke zwischen leisen Stimmen und lauten Intros.',
      'help.skip_vs_played': 'Überspringen vs. Als gehört markieren: Überspringen behält deine Position unter „Weiterhören“; „Als gehört“ setzt sie zurück.',
      'help.offline_cache': 'Offline-Cache & Sync: Heruntergeladene Episoden werden lokal im Browser-CacheStorage für Offline-Wiedergabe gespeichert.',
      'help.reset_tips': 'Hilfe-Tipps zurücksetzen',
      'help.tips_reset_toast': 'Alle Hilfe-Tipps wurden wiederhergestellt.',

      // Settings / Language
      'settings.language': 'Sprache',
      'settings.language_desc': 'Wähle deine bevorzugte Oberflächensprache.',
      'settings.lang_en': 'English',
      'settings.lang_de': 'Deutsch',

      // Common actions & toasts
      'toast.added_queue': 'Zur Warteschlange hinzugefügt',
      'toast.added_fav': 'Zu Favoriten hinzugefügt',
      'toast.removed_fav': 'Aus Favoriten entfernt',
      'toast.followed': '„{title}“ abonniert',
      'toast.lang_changed': 'Sprache auf Deutsch umgestellt',

      // Filters, Sort & Cards
      'filter.unplayed': 'Ungehört',
      'filter.played': 'Gehört',
      'filter.all_episodes': 'Alle Episoden',
      'sort.newest': 'Neueste zuerst',
      'sort.oldest': 'Älteste zuerst',
      'ui.show_all': 'Alle anzeigen ({count})',
      'ui.resumes_at': 'weiter bei {time}',

      // Relative dates
      'date.today': 'Heute',
      'date.yesterday': 'Gestern',
      'date.just_now': 'Gerade eben',
      'date.m_ago': 'vor {n} Min.',
      'date.h_ago': 'vor {n} Std.',
      'date.d_ago': 'vor {n} T.',
      'date.days_ago': 'vor {n} Tagen',
      'date.w_ago': 'vor {n} Wo.',
      'date.week_ago': 'vor 1 Woche',
      'date.weeks_ago': 'vor {n} Wochen',
      'date.month_ago': 'vor 1 Monat',
      'date.months_ago': 'vor {n} Monaten',
      'date.year_ago': 'vor 1 Jahr',
      'date.years_ago': 'vor {n} Jahren',

      // Card & Feed actions
      'card.share_podcast': 'Podcast teilen',
      'card.remove_podcast': 'Podcast entfernen',
      'card.notes_links': 'Notizen & Links',
      'card.add_favorites': 'Zu Favoriten hinzufügen',
      'card.remove_favorites': 'Aus Favoriten entfernen',
      'card.download_offline': 'Für Offline herunterladen',
      'card.share_episode': 'Episode teilen',
      'card.goto_podcast': 'Zum Podcast',
      'card.play_all': 'Alle abspielen',
      'card.shuffle': 'Zufallswiedergabe',
      'card.subscribed': 'Abonniert',
      'card.unsubscribe': 'Deabonnieren',
      'card.share': 'Teilen',
      'card.resume_short': 'Weiter {time}',
      'card.play_paren': 'Abspielen ({time})',
      'card.resume_paren': 'Weiter ({time})',
      'feed.episodes_count': '{n} Episoden',
      'fav.empty': 'Noch keine Lieblingsepisoden. Klicke bei einer Episode auf das Herz, um sie hier zu speichern.',
      'dl.empty': 'Noch keine Episoden für die Offline-Wiedergabe heruntergeladen.',
      'discover.rediscover': 'Bibliothek neu entdecken',
      'discover.from_shows': 'AUS DEINEN SHOWS',
      'discover.pick_up': '⏳ Dort weitermachen, wo du aufgehört hast • Weiter bei {time}',
      'notes.analysis_inactive': 'Audio-Analyse nicht aktiv',
      'notes.enable_analysis': 'Audio-Klassifizierer oder Interaktive Transkripte in den Einstellungen aktivieren →',

      // Favorites & Downloads headers
      'fav.title': 'Lieblingsepisoden',
      'fav.subtitle': 'Deine gespeicherten Episoden aus allen Podcasts, mit deinem Konto synchronisiert.',
      'dl.title': 'Offline-Downloads',
      'dl.subtitle': 'Episoden auf diesem Gerät für die Offline-Wiedergabe ohne Internet.',
      'dl.clear_cache': 'Audio-Cache leeren',

      // AI Taste Profile & Discover
      'taste.title': 'KI-Geschmacksprofil',
      'taste.recalibrate': 'Neu kalibrieren',
      'taste.engine': 'Lokale KI-Geschmacks-Engine',
      'discover.cat_all': 'Alle',
      'discover.cat_podcasts': 'Podcasts',
      'discover.cat_audiobooks': 'Hörbücher',
      'discover.cat_youtube': 'YouTube',
      'discover.cat_ytmusic': 'YT Music',
      'discover.search_placeholder': 'Podcasts, Hörbücher, YouTube suchen oder URL einfügen...',
      'discover.search_btn': 'Suchen / Hinzufügen',

      // Header & Account
      'account.guest': 'Gastmodus',
      'account.logged_in': 'angemeldet',
      'account.login': 'Anmelden',
      'account.sign_out': 'Abmelden',
      'account.resync': 'Neu syncen',

      // Sort Dropdowns
      'sort.title_asc': 'Titel (A bis Z)',
      'sort.title_desc': 'Titel (Z bis A)',
      'sort.podcast_asc': 'Podcast-Name',
      'sort.duration_asc': 'Kürzeste zuerst',
      'sort.duration_desc': 'Längste zuerst',
      'feeds_sort.recent': 'zuletzt gehört',
      'feeds_sort.newest': 'neue Episoden zuerst',
      'feeds_sort.added_desc': 'zuletzt abonniert',
      'feeds_sort.type': 'Typ (Podcast / Hörbuch)',
      'feeds_sort.unplayed': 'meiste ungehörte',
      'feeds_sort.added_asc': 'älteste Abos',
      'feeds_sort.name_asc': 'Name (A bis Z)',
      'feeds_sort.name_desc': 'Name (Z bis A)',
      'feed.unplayed_count': '{unplayed} ungehört • {total} Episoden',
      'player.shuffle_on': 'Zufallswiedergabe (AN)',
      'player.shuffle_off': 'Zufallswiedergabe (AUS)',

      // Settings Panel
      'settings.install_title': 'auf Gerät installieren',
      'settings.install_desc': 'Füge Anypod deinem Startbildschirm oder Desktop hinzu — für Offline-Hören, Sperrbildschirm-Steuerung und schnelleres Laden.',
      'settings.install_btn': 'App installieren',
      'settings.appearance_title': 'Erscheinungsbild',
      'settings.appearance_desc': 'Wähle das Design oder folge deiner Systemeinstellung.',
      'settings.theme_system': 'System',
      'settings.theme_dark': 'Dunkel',
      'settings.theme_light': 'Hell',
      'settings.sync_title': 'Cloud-Sync-Status',
      'settings.sync_guest': 'Als Gast angemeldet / lokaler Stand.',
      'settings.sync_btn': 'Konto / Magic Login',
      'settings.opml_title': 'Feeds importieren / exportieren (OPML)',
      'settings.opml_desc': 'Übertrage Abos aus Apple Podcasts, Pocket Casts oder AntennaPod per OPML-Datei.',
      'settings.opml_import': 'OPML-Datei importieren',
      'settings.opml_export': 'Abos exportieren (OPML)',
      'settings.exp_title': 'Experimentelle Funktionen',
      'settings.exp_desc': 'Audioanalyse- und Visualizer-Funktionen aktivieren. Experimentell – funktioniert je nach CORS-Einstellung nicht bei jedem Stream.',
      'settings.exp_classifier': 'Audio-Klassifizierer',
      'settings.exp_classifier_desc': 'Erkennt Sprache vs. Musik per FFT-Spektralanalyse',
      'settings.exp_transcript_live': 'Live-Transkription',
      'settings.exp_transcript_live_desc': 'Sprache-zu-Text beim Hören – erstellt ein Zeitstempel-Transkript in Echtzeit (Chrome/Edge/Safari)',
      'settings.exp_jump': 'Sprach- & Musik-Sprungtasten',
      'settings.exp_jump_desc': 'Zeigt Sprungtasten für Sprache und Musik in der Player-Leiste',
      'settings.exp_voice_boost': 'Voice-Boost-Taste',
      'settings.exp_voice_boost_desc': 'Zeigt die Taste für Sprachverstärkung (Normalisierung) in der Player-Leiste',
      'settings.exp_transcript': 'Interaktive Transkripte',
      'settings.exp_transcript_desc': 'Aktiviert Transkript-Ansicht, Karaoke-Auto-Scroll und Transkript-Tasten',
      'settings.diag_title': 'Diagnose & Live-Sitzungsprotokoll',
      'settings.diag_desc': 'Zeichnet Audio-Pipeline-Ereignisse, Player-Pausen, Hintergrundwechsel und Stream-Fehler auf. Bericht per Klick kopieren.',
      'settings.diag_verbose': 'Ausführliche Player-Diagnoseprotokolle',
      'settings.diag_verbose_desc': 'Protokolliert hochfrequente Puffer-, Wiedergabe- und Telemetrie-Ereignisse',
      'settings.diag_copy': 'Diagnosebericht kopieren',
      'settings.diag_clear': 'Logs leeren',
      'settings.diag_testbed': 'audio.html Testumgebung',
      'settings.cache_title': 'Cache- & Speicherverwaltung',
      'settings.cache_desc': 'App-Bundle neu laden und Cache aktualisieren, ohne Anmeldung oder Abos zu verlieren.',
      'settings.cache_refresh': 'Alle Feeds & Metadaten aktualisieren',
      'settings.cache_reload': 'App neu laden & Cache aktualisieren',
      'settings.cache_reset': 'Lokalen Speicher komplett zurücksetzen',
      'settings.delete_title': 'Cloud-Konto löschen',
      'settings.delete_desc': 'Löscht E-Mail, synchronisierte Abos, Wiedergabeverlauf und Cloud-Sitzungen dauerhaft aus der Datenbank.',
      'settings.delete_btn': 'Konto & Cloud-Daten löschen',
      'settings.studio_title': 'Anypod Studio (Podcast-Hosting)',
      'settings.studio_desc': 'Hoste deinen Podcast auf Cloudflare R2 ohne Egress-Gebühren, mit Podcasting-2.0-Feeds und Web-Audio-Kapiteln.',
      'settings.studio_btn': 'Creator Studio öffnen',
      'settings.oss_title': 'Open Source & Kontakt',
      'settings.oss_desc': 'Anypod ist lokale, datenschutzfreundliche Open-Source-Software unter der GNU AGPLv3.',
      'settings.oss_github': 'GitHub (Open Source)',
      'settings.oss_issue': 'Problem melden',

      // Modals
      'auth.title': 'Cloud-Sync (optional)',
      'auth.subtitle': 'Höre frei ohne Konto. Melde dich nur an, wenn du Warteschlange und Verlauf geräteübergreifend synchronisieren möchtest — ohne Passwort.',
      'auth.email_label': 'Deine E-Mail-Adresse',
      'auth.send_link': 'Magic-Link senden',
      'auth.continue_guest': 'Ohne Konto fortfahren',
      'auth.footnote': 'Kein Spam. Keine Passwörter. Jederzeit frei hören.',
      'sleep.title': 'Sleep-Timer',
      'sleep.subtitle': 'Wiedergabe nach festgelegter Zeit automatisch stoppen:',
      'sleep.end_ep': 'Ende der Episode',
      'sleep.end_queue': 'Ende der Warteschlange',
      'sleep.off': 'Timer ausschalten',
      'sleep.fade': 'Lautstärke in den letzten 30s sanft ausblenden',
      'confirm.title': 'Aus Bibliothek entfernen',
      'confirm.msg': 'Möchtest du diesen Podcast wirklich deabonnieren?',
      'confirm.cancel': 'Abbrechen',
      'confirm.remove': 'Entfernen',
      'notes.play': 'Episode abspielen',
      'notes.tab_notes': 'Shownotes',
      'notes.tab_chapters': 'Kapitel',
      'notes.tab_transcript': 'Transkript',
      'add.title': 'Podcast-Feed suchen oder hinzufügen',
      'add.nav_topics': 'Themen entdecken',
      'add.nav_search': 'Suche & Ergebnisse',
      'add.nav_rss': 'Direkte RSS-URL',
      'add.explore_title': 'Nach Kategorie & Thema entdecken',
      'add.search_placeholder': 'Podcast-Name oder Thema suchen...',
      'add.search_btn': 'Suchen',
      'add.rss_label': 'Oder direkte RSS-Feed-URL einfügen',
      'add.rss_btn': 'URL hinzufügen'
    }
  };

  const listeners = new Set();

  function detectLanguage() {
    try {
      const saved = global.localStorage && global.localStorage.getItem(STORAGE_KEY);
      if (saved && SUPPORTED_LANGS.includes(saved)) return saved;
    } catch (_) {}
    const navLang = (global.navigator && (global.navigator.language || global.navigator.userLanguage)) || 'en';
    return String(navLang).toLowerCase().startsWith('de') ? 'de' : 'en';
  }

  let currentLang = detectLanguage();

  function t(key, vars) {
    const dict = DICTIONARIES[currentLang] || DICTIONARIES.en;
    let str = dict[key] !== undefined ? dict[key] : (DICTIONARIES.en[key] !== undefined ? DICTIONARIES.en[key] : key);
    if (vars && typeof vars === 'object') {
      for (const [k, v] of Object.entries(vars)) {
        str = str.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v));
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

  function setLanguage(lang) {
    if (!SUPPORTED_LANGS.includes(lang) || lang === currentLang) return currentLang;
    currentLang = lang;
    try {
      global.localStorage && global.localStorage.setItem(STORAGE_KEY, lang);
    } catch (_) {}
    applyI18n();
    listeners.forEach((cb) => {
      try { cb(lang); } catch (_) {}
    });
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
    SUPPORTED_LANGS
  };

  global.AnypodI18n = api;
  global.t = t;

  if (global.document) {
    if (global.document.readyState === 'loading') {
      global.document.addEventListener('DOMContentLoaded', () => applyI18n());
    } else {
      applyI18n();
    }
  }
})(window);
