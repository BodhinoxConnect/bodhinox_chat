// v2.0-h who hears whom, checked on the connections made in a fake AudioContext.
import { describe, expect, it, vi } from 'vitest';
import { createBridgeMixer, mixRoutes } from './audio-mixer';

class Node {
  to = new Set<Node>();
  gain = { value: 1 };
  stream: { getAudioTracks: () => string[] };
  constructor(public name: string) { this.stream = { getAudioTracks: () => [`track of ${name}`] }; }
  connect(node: Node) { this.to.add(node); }
  disconnect() { this.to.clear(); }
}
function setup() {
  const nodes: Node[] = [];
  const make = (name: string) => { const node = new Node(name); nodes.push(node); return node; };
  const outputs = ['customer', 'guest'];
  const close = vi.fn(async () => undefined);
  const context = {
    createMediaStreamDestination: () => make(`to ${outputs.shift()}`),
    createMediaStreamSource: (stream: string) => make(stream),
    createGain: () => make('gain'),
    close,
  };
  const mixer = createBridgeMixer({
    context: context as unknown as AudioContext, createStream: (track) => track as unknown as MediaStream,
    mic: 'mic' as unknown as MediaStreamTrack, customer: 'customer voice' as unknown as MediaStream,
  });
  /** Everything audible at an output. */
  const heard = (output: string) => {
    const reaches = (node: Node): boolean => node.name === output || (node.gain.value > 0 && [...node.to].some(reaches));
    return nodes.filter((node) => !node.name.startsWith('to ') && node.name !== 'gain' && reaches(node)).map((node) => node.name);
  };
  return { mixer, nodes, heard, close };
}

describe('bridge mixer', () => {
  it('routing table before and after a hand-over', () => {
    expect(mixRoutes({ handedOver: false })).toEqual({ micToCustomer: true, micToGuest: true, guestToCustomer: true, customerToGuest: true });
    expect(mixRoutes({ handedOver: true })).toEqual({ micToCustomer: false, micToGuest: false, guestToCustomer: true, customerToGuest: true });
  });
  it('the customer hears host and guest, the guest hears customer and host, nobody hears themselves', () => {
    const { mixer, heard } = setup();
    expect([mixer.toCustomerTrack, mixer.toGuestTrack]).toEqual(['track of to customer', 'track of to guest']);
    expect(heard('to customer')).toEqual(['mic']);
    mixer.setGuest('guest voice' as unknown as MediaStream);
    expect(heard('to customer')).toEqual(['mic', 'guest voice']);
    expect(heard('to guest')).toEqual(['mic', 'customer voice']);
  });
  it('a hand-over silences the host to both; removing the guest and closing disconnect everything', () => {
    const { mixer, nodes, heard, close } = setup();
    mixer.setGuest('guest voice' as unknown as MediaStream);
    mixer.setHandedOver(true);
    expect([heard('to customer'), heard('to guest')]).toEqual([['guest voice'], ['customer voice']]);
    mixer.setGuest(null);
    expect(heard('to customer')).toEqual([]);
    mixer.close();
    expect(nodes.every((node) => node.to.size === 0)).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
