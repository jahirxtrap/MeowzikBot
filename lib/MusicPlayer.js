const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  StreamType,
  entersState,
  NoSubscriberBehavior,
} = require('@discordjs/voice');
const {createStream, getRelated, preloadTrack, resolveRelated} = require('./youtube');
const store = require('./store');

const LOOP_CYCLE = {off: 'track', track: 'queue', queue: 'off'};
const ALONE_TIMEOUT_MS = 30 * 60 * 1000;
const RECONNECT_TIMEOUT_MS = 15_000;
const MAX_REJOINS = 3;
const MAX_CONSECUTIVE_FAILURES = 5;
const RETRY_BACKOFF_MS = 2_000;
const MAX_SEEDS = 12;
const MAX_HISTORY = 60;
const MAX_PLAYED = 50;

class MusicPlayer {
  constructor(guild, client) {
    this.guild = guild;
    this.client = client;
    this.queue = [];
    this.played = [];
    this.current = null;
    this.loopMode = 'off';
    this.volume = 1;
    this.connection = null;
    this.voiceChannelId = null;
    this.currentProcess = null;
    this.skipping = false;
    this.stopping = false;
    this.shuffleMode = false;
    this.forceNext = null;
    this.autoplayPick = null;
    this.advancing = false;
    this.aloneTimer = null;
    this.retryTimer = null;
    this.failureStreak = 0;
    this.rejoins = 0;

    const cfg = store.getGuild(guild.id);
    this.autoplay = !!(cfg && cfg.autoplay);
    this.seeds = [];
    this.history = [];
    this.lastPlayed = null;

    this.player = createAudioPlayer({
      behaviors: {noSubscriber: NoSubscriberBehavior.Play},
    });

    this.player.on(AudioPlayerStatus.Idle, () => this.handleTrackEnd());
    this.player.on(AudioPlayerStatus.Playing, () => {
      const t = this.current;
      console.log(
        `[player:${this.guild.id}] now playing: ${t && t.title} (requested by ${t && t.requestedBy})`,
      );
    });
    this.player.on('error', (err) => {
      console.error(`[player:${this.guild.id}] audio error:`, err.message);
      this.handleTrackEnd();
    });
  }

  connect(voiceChannel) {
    const ready = this.connection && this.connection.state.status === VoiceConnectionStatus.Ready;
    if (ready && this.voiceChannelId === voiceChannel.id) return;

    const connection = joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId: this.guild.id,
      adapterCreator: this.guild.voiceAdapterCreator,
      selfDeaf: true,
    });
    this.voiceChannelId = voiceChannel.id;
    if (connection === this.connection) return;
    this.connection = connection;
    this.connection.subscribe(this.player);

    this.connection.on('error', (err) => {
      console.error(`[player:${this.guild.id}] voice connection error:`, err.message);
    });

    this.connection.on('stateChange', (oldState, newState) =>
      this.handleConnectionState(connection, oldState, newState),
    );

    this.handleVoiceStateUpdate();
    this.awaitVoice(connection);
  }

  handleConnectionState(connection, oldState, newState) {
    if (newState.networking && newState.networking !== oldState.networking) {
      newState.networking.once('close', (code) =>
        console.error(`[player:${this.guild.id}] voice socket closed with code ${code}`),
      );
    }
    if (this.connection !== connection) return;
    if (newState.status === VoiceConnectionStatus.Ready) {
      this.rejoins = 0;
      return;
    }
    const dropped =
      oldState.status === VoiceConnectionStatus.Ready ||
      (newState.status === VoiceConnectionStatus.Disconnected &&
        oldState.status !== VoiceConnectionStatus.Disconnected);
    if (!dropped) return;
    console.error(`[player:${this.guild.id}] voice dropped to ${newState.status}`);
    this.awaitVoice(connection);
  }

  async awaitVoice(connection) {
    const recovered = await entersState(connection, VoiceConnectionStatus.Ready, RECONNECT_TIMEOUT_MS)
      .then(() => true, () => false);
    if (recovered || this.connection !== connection) return;
    const stuck = `voice stuck in ${connection.state.status}`;
    const channel = this.guild.channels.cache.get(this.voiceChannelId);
    if (!channel || this.rejoins >= MAX_REJOINS) {
      this.handleDisconnected(stuck);
      return;
    }
    this.rejoins += 1;
    console.error(`[player:${this.guild.id}] ${stuck}; rejoining (${this.rejoins}/${MAX_REJOINS})`);
    this.dropConnection();
    this.connect(channel);
  }

  enqueue(track) {
    this.enqueueMany([track]);
  }

  enqueueMany(tracks) {
    for (const t of tracks) {
      this.queue.push(t);
      this.addSeed(t);
    }
    if (!this.current && !this.advancing) return this.playNext();
    this.updatePanel();
    if (this.current) this.preloadNext();
  }

  upcomingTrack() {
    const repeats =
      this.current &&
      !this.current.autoplay &&
      (this.loopMode === 'track' || (this.loopMode === 'queue' && !this.queue.length));
    if (repeats) return this.current;
    return this.shuffleMode && this.queue.length > 1 ? null : this.queue[0] || null;
  }

  preloadNext() {
    const next = this.upcomingTrack();
    this.autoplayPick = null;
    if (next) preloadTrack(next);
    else if (this.autoplay && !this.queue.length) this.autoplayPick = this.getAutoplayTrack();
  }

  takeFromQueue() {
    if (this.forceNext) {
      const t = this.forceNext;
      this.forceNext = null;
      return t;
    }
    if (!this.queue.length) return null;
    if (this.shuffleMode) {
      return this.queue.splice(Math.floor(Math.random() * this.queue.length), 1)[0];
    }
    return this.queue.shift();
  }

  async playNext() {
    if (this.advancing) return;
    this.advancing = true;
    let failed = false;
    try {
      let track = this.takeFromQueue();

      if (!track && this.autoplay && !this.stopping) {
        if (!this.inVoiceChannel()) {
          this.stopping = false;
          this.current = null;
          this.updatePanel();
          return;
        }
        const pick = this.autoplayPick;
        this.autoplayPick = null;
        const auto = (await pick) || (await this.getAutoplayTrack());
        track = this.takeFromQueue() || auto;
      }
      this.stopping = false;

      if (!track) {
        this.current = null;
        this.updatePanel();
        return;
      }

      this.current = track;
      await this.startTrack(track);
      this.failureStreak = 0;
    } catch (err) {
      console.error(`[player:${this.guild.id}] failed to play current track:`, err.message);
      this.current = null;
      failed = true;
      this.failureStreak += 1;
    } finally {
      this.advancing = false;
    }
    if (!failed) return;
    if (this.failureStreak >= MAX_CONSECUTIVE_FAILURES) {
      const streak = this.failureStreak;
      this.failureStreak = 0;
      this.handleDisconnected(`${streak} tracks failed in a row`);
      return;
    }
    this.clearRetryTimer();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.playNext();
    }, RETRY_BACKOFF_MS * this.failureStreak);
  }

  async startTrack(track) {
    if (this.connection) {
      await entersState(this.connection, VoiceConnectionStatus.Ready, 20_000);
    }

    const {stream, process} = createStream(track);
    this.currentProcess = process;

    const resource = createAudioResource(stream, {inputType: StreamType.Arbitrary});
    this.player.play(resource);

    if (track.id) {
      this.lastPlayed = {id: track.id, url: track.url};
      this.pushHistory(track.id);
    }
    this.updatePanel();
    this.preloadNext();
  }

  handleTrackEnd() {
    this.killProcess();

    if (this.current) {
      const existing = this.played.findIndex((t) => t.id === this.current.id);
      if (existing >= 0) this.played.splice(existing, 1);
      this.played.push(this.current);
      if (this.played.length > MAX_PLAYED) this.played.shift();
    }

    if (this.current && !this.skipping && !this.current.autoplay) {
      if (this.loopMode === 'track') this.queue.unshift(this.current);
      else if (this.loopMode === 'queue') this.queue.push(this.current);
    }
    this.skipping = false;
    this.current = null;
    if (!this.inVoiceChannel()) {
      this.updatePanel();
      return;
    }
    this.playNext();
  }

  async getAutoplayTrack() {
    const candidates = [];
    if (this.lastPlayed) candidates.push(this.lastPlayed);
    for (let i = this.seeds.length - 1; i >= 0; i -= 1) {
      const {id, url} = this.seeds[i];
      if (id && !candidates.some((c) => c.id === id)) candidates.push({id, url});
    }
    if (!candidates.length) return null;

    for (const seed of candidates.slice(0, 5)) {
      try {
        const related = await getRelated(seed, this.history);
        if (!related) continue;
        this.pushHistory(related.id);

        const track = await resolveRelated(related);
        track.requestedBy = 'Autoplay';
        track.autoplay = true;
        return track;
      } catch {
      }
    }
    return null;
  }

  addSeed(track) {
    if (!track || !track.id) return;
    this.seeds = this.seeds.filter((s) => s.id !== track.id);
    this.seeds.push(track);
    if (this.seeds.length > MAX_SEEDS) this.seeds.shift();
  }

  pushHistory(id) {
    this.history.push(id);
    if (this.history.length > MAX_HISTORY) this.history.shift();
  }

  setAutoplay(value) {
    this.autoplay = !!value;
    store.setGuild(this.guild.id, {autoplay: this.autoplay});
    this.updatePanel();
    if (
      this.autoplay &&
      !this.current &&
      this.queue.length === 0 &&
      (this.seeds.length || this.lastPlayed)
    ) {
      this.playNext();
    }
    return this.autoplay;
  }

  toggleAutoplay() {
    return this.setAutoplay(!this.autoplay);
  }

  inVoiceChannel() {
    const me = this.guild.members.me;
    return !!(me && me.voice && me.voice.channelId);
  }

  isPaused() {
    return this.player.state.status === AudioPlayerStatus.Paused;
  }

  togglePause() {
    if (this.isPaused()) {
      this.player.unpause();
      return false;
    }
    this.player.pause();
    return true;
  }

  pause() {
    this.player.pause();
  }

  skip() {
    if (!this.current) return false;
    this.skipping = true;
    this.player.stop();
    return true;
  }

  stop() {
    this.queue = [];
    this.skipping = true;
    this.stopping = true;
    this.current = null;
    this.player.stop();
    this.killProcess();
    this.updatePanel();
  }

  shuffleQueue() {
    for (let i = this.queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [this.queue[i], this.queue[j]] = [this.queue[j], this.queue[i]];
    }
  }

  toggleShuffle() {
    this.shuffleMode = !this.shuffleMode;
    if (this.shuffleMode) this.shuffleQueue();
    this.updatePanel();
    return this.shuffleMode;
  }

  toggleFavorite() {
    if (!this.current) return false;
    const added = store.toggleFavorite(this.guild.id, this.current);
    this.updatePanel();
    return added;
  }

  previous() {
    if (!this.played.length) return false;
    return this.playTrackNow(this.played[this.played.length - 1]);
  }

  playTrackNow(track) {
    if (!track) return false;
    this.forceNext = track;
    if (this.current) this.skip();
    else this.playNext();
    return true;
  }

  cycleLoop() {
    this.loopMode = LOOP_CYCLE[this.loopMode];
    this.updatePanel();
    return this.loopMode;
  }

  killProcess() {
    if (this.currentProcess) {
      try {
        this.currentProcess.kill();
      } catch {
      }
      this.currentProcess = null;
    }
  }

  handleVoiceStateUpdate() {
    if (!this.connection) return;
    const me = this.guild.members.me;
    const botChannelId = me && me.voice ? me.voice.channelId : null;

    if (!botChannelId) {
      const settled = [VoiceConnectionStatus.Ready, VoiceConnectionStatus.Disconnected];
      if (settled.includes(this.connection.state.status)) {
        this.handleDisconnected('removed from the voice channel');
      }
      return;
    }
    if (botChannelId !== this.voiceChannelId) this.voiceChannelId = botChannelId;

    const channel = this.guild.channels.cache.get(this.voiceChannelId);
    const humans = channel ? channel.members.filter((m) => !m.user.bot).size : 0;
    if (humans === 0) this.startAloneTimer();
    else this.clearAloneTimer();
  }

  handleDisconnected(reason) {
    if (!this.connection) return;
    this.voiceChannelId = null;
    this.leaveVoice(reason);
  }

  leaveVoice(reason) {
    console.log(`[player:${this.guild.id}] leaving voice: ${reason}`);
    this.clearAloneTimer();
    this.clearRetryTimer();
    this.killProcess();
    try {
      this.player.stop();
    } catch {
    }
    this.dropConnection();
    this.updatePanel();
  }

  dropConnection() {
    const connection = this.connection;
    this.connection = null;
    try {
      connection?.destroy();
    } catch {
    }
  }

  startAloneTimer() {
    if (this.aloneTimer) return;
    this.aloneTimer = setTimeout(
      () => this.destroy('alone in the channel for 30 minutes'),
      ALONE_TIMEOUT_MS,
    );
  }

  clearAloneTimer() {
    if (this.aloneTimer) {
      clearTimeout(this.aloneTimer);
      this.aloneTimer = null;
    }
  }

  clearRetryTimer() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  destroy(reason) {
    this.queue = [];
    this.current = null;
    this.leaveVoice(reason);
    require('./players').remove(this.guild.id);
  }

  updatePanel() {
    require('./panel')
      .refresh(this)
      .catch(() => {
      });
  }
}

module.exports = MusicPlayer;
