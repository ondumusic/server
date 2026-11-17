import type { Track } from "../types";
import { shuffle } from "../utils/shuffle";

export type QueueItem = {
  track: Track;
  meta?: {
    [key: string]: string;
  };
};

export interface QueueState {
  isShuffled: boolean;
  currentItem?: QueueItem;
  currentTrack?: Track;
  currentTrackIndex: number;
  upNext: QueueItem[];
  history: QueueItem[];
  hasPrevTrack: boolean;
  hasNextTrack: boolean;
}

type Listener = () => void;

export class QueueService {
  // the queue contains the actual tracks and potential metadata (like which
  // playlist the track in the queue is from).
  #queue: QueueItem[] = [];

  // the order contains a list of indexes of queue items, normally this would
  // be in order but when shuffling they can be out of order.
  #order: number[] = [];

  // the current position in the queue
  #position = -1;

  // state
  #isShuffled = false;
  #state: QueueState = this.#createState();
  get = (): QueueState => this.#state;

  // events
  #listeners = new Set<Listener>();
  subscribe = (listener: Listener): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  getNextTrack(): Track | undefined {
    return this.#queue[this.#order[this.#position + 1]]?.track;
  }

  prevTrack() {
    this.#position = Math.max(-1, this.#position - 1);
    this.#changed();
  }

  nextTrack() {
    const next = this.#position + 1;
    // if it reached end of queue it should reset to -1 and stop playback.
    this.#position = next >= this.#queue.length ? -1 : next;
    this.#changed();
  }

  toggleShuffle() {
    // it should only shuffle upcoming tracks and avoid adding tracks that
    // we already heard from being added to upNext again.
    const upcoming = this.#upcoming;
    if (this.#isShuffled) {
      upcoming.sort((a, b) => a - b);
    } else {
      shuffle(upcoming);
    }

    this.#order = [...this.#order.slice(0, this.#position + 1), ...upcoming];
    this.#isShuffled = !this.#isShuffled;
    this.#changed();
  }

  skipToTrackIndex(trackIndex: number) {
    this.#position = trackIndex;
    this.#changed();
  }

  addQueueNext(items: QueueItem[]) {
    const upcoming = this.#upcoming;
    const queueIndex = upcoming.length
      ? Math.min(...upcoming)
      : this.#queue.length;
    this.#insert(items, queueIndex, this.#position + 1);
    this.#changed();
  }

  addQueueAfter(items: QueueItem[]) {
    this.#insert(items, this.#queue.length, this.#queue.length);
    this.#changed();
  }

  addQueueAtIndex(items: QueueItem[], index: number) {
    // insert in the queue where they are dropped, even when shuffling.
    const before = this.#isShuffled
      ? undefined
      : this.#upcoming[index - (this.#position + 1)];

    this.#insert(items, before ?? this.#queue.length, index);
    this.#changed();
  }

  rearrangeQueue(indexes: Set<number>, index: number) {
    const start = this.#position + 1;
    const upcoming = this.#upcoming;

    // take the moved items out and put them before the target index
    const moved = upcoming.filter((_, i) => indexes.has(start + i));
    const reordered = upcoming.filter((_, i) => !indexes.has(start + i));
    const count = [...indexes].filter((i) => i < index).length;
    reordered.splice(index - start - count, 0, ...moved);

    // when shuffling we can just change the order of items, but when not
    // shuffling we need to actually update the queue order too.
    if (this.#isShuffled) {
      this.#order = [...this.#order.slice(0, start), ...reordered];
    } else {
      const rearranged = [...this.#queue];
      upcoming.forEach((slot, i) => {
        rearranged[slot] = this.#queue[reordered[i]];
      });
      this.#queue = rearranged;
    }

    this.#changed();
  }

  replaceQueue(
    items: QueueItem[],
    {
      startWithItem,
      shuffled = false,
    }: {
      startWithItem?: QueueItem;
      shuffled?: boolean;
    } = {},
  ) {
    let startIndex = startWithItem ? items.indexOf(startWithItem) : 0;
    startIndex = Math.max(Math.min(items.length - 1, startIndex), 0);

    this.#queue = items;
    this.#order = items.map((_, i) => i);
    if (shuffled) {
      shuffle(this.#order);
      startIndex = 0;
    }

    this.#isShuffled = shuffled;
    this.#position = startIndex;
    this.#changed();
  }

  removeFromQueue(trackIndexes: number[]) {
    this.#remove(trackIndexes.map((i) => this.#order[i]));
    this.#changed();
  }

  clearNextTracks() {
    this.#remove(this.#upcoming);
    this.#changed();
  }

  clearHistory() {
    if (this.#position <= 0) return;
    this.#remove(this.#order.slice(0, this.#position));
    this.#position = 0;
    this.#changed();
  }

  clearQueue() {
    this.#queue = [];
    this.#order = [];
    this.#isShuffled = false;
    this.#position = -1;
    this.#changed();
  }

  get #upcoming(): number[] {
    return this.#order.slice(this.#position + 1);
  }

  #insert(items: QueueItem[], queueIndex: number, position: number) {
    // if the queue was empty we can go to position 0 and start playback
    if (this.#queue.length === 0) this.#position = 0;

    // everything from queueIndex onwards needs to move to make space for
    // the new items
    const order = this.#order.map((i) =>
      i >= queueIndex ? i + items.length : i,
    );

    // add the new item positions to the order too
    const added = items.map((_, i) => queueIndex + i);
    order.splice(position, 0, ...added);

    this.#order = order;
    this.#queue = this.#queue.toSpliced(queueIndex, 0, ...items);
  }

  #remove(queueIndexes: number[]) {
    const remove = new Set(queueIndexes);

    // remove items from queue and order and re-shift order as-needed.
    this.#queue = this.#queue.filter((_, i) => !remove.has(i));
    this.#order = this.#order
      .filter((i) => !remove.has(i))
      .map((i) => i - queueIndexes.filter((r) => r < i).length);
  }

  #changed() {
    this.#state = this.#createState();
    for (const listener of this.#listeners) listener();
  }

  #createState(): QueueState {
    const toItem = (queueIndex: number) => this.#queue[queueIndex];
    const currentItem = this.#queue[this.#order[this.#position]];

    return {
      isShuffled: this.#isShuffled,
      currentItem,
      currentTrack: currentItem?.track,
      currentTrackIndex: this.#position,
      upNext: this.#upcoming.map(toItem),
      history: this.#order.slice(0, Math.max(0, this.#position)).map(toItem),
      hasPrevTrack: this.#position > 0,
      hasNextTrack: this.#position < this.#queue.length - 1,
    };
  }
}

export const queue = new QueueService();
