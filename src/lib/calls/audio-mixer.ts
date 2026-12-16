/**
 * The sound of a live call with a teammate on it (v2.0-h), mixed in the browser of the member who holds the call (the
 * host): the customer hears host and guest, the guest hears customer and host. What the host hears is played by the call's
 * and the guest's own audio elements, not here. After a hand-over the host's microphone reaches nobody (the call is
 * also muted, for its recording: bridge-controller.ts); mute needs nothing here, because the microphone given to the mixer is the call's own clone, already silent while muted.
 */
export interface MixRoutes { micToCustomer: boolean; micToGuest: boolean; guestToCustomer: boolean; customerToGuest: boolean }

export function mixRoutes({ handedOver }: { handedOver: boolean }): MixRoutes {
  return { micToCustomer: !handedOver, micToGuest: !handedOver, guestToCustomer: true, customerToGuest: true };
}

export interface BridgeMixer {
  toCustomerTrack: MediaStreamTrack;
  toGuestTrack: MediaStreamTrack;
  setGuest(stream: MediaStream | null): void;
  setHandedOver(handedOver: boolean): void;
  close(): void;
}

/** The context must be running (openAudioContext): a suspended one would send the customer silence. */
export function createBridgeMixer({ context, createStream, mic, customer }: {
  context: AudioContext; createStream: (track: MediaStreamTrack) => MediaStream; mic: MediaStreamTrack; customer: MediaStream;
}): BridgeMixer {
  const toCustomer = context.createMediaStreamDestination();
  const toGuest = context.createMediaStreamDestination();
  const micSource = context.createMediaStreamSource(createStream(mic));
  const customerSource = context.createMediaStreamSource(customer);
  const micToCustomer = context.createGain();
  const micToGuest = context.createGain();
  micSource.connect(micToCustomer);
  micSource.connect(micToGuest);
  micToCustomer.connect(toCustomer);
  micToGuest.connect(toGuest);
  customerSource.connect(toGuest);
  let guestSource: MediaStreamAudioSourceNode | null = null;

  const apply = (routes: MixRoutes) => {
    micToCustomer.gain.value = routes.micToCustomer ? 1 : 0;
    micToGuest.gain.value = routes.micToGuest ? 1 : 0;
  };
  apply(mixRoutes({ handedOver: false }));

  return {
    toCustomerTrack: toCustomer.stream.getAudioTracks()[0],
    toGuestTrack: toGuest.stream.getAudioTracks()[0],
    setGuest(stream) {
      guestSource?.disconnect();
      guestSource = stream ? context.createMediaStreamSource(stream) : null;
      guestSource?.connect(toCustomer);
    },
    setHandedOver: (handedOver) => apply(mixRoutes({ handedOver })),
    close() {
      for (const node of [guestSource, micSource, customerSource, micToCustomer, micToGuest]) node?.disconnect();
      guestSource = null;
      void context.close().catch(() => undefined);
    },
  };
}
