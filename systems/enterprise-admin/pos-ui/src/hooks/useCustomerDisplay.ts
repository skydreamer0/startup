import { posLocation } from '../posLocation';
import { useEffect } from 'react';
import { useCartStore } from '../store/cartStore';

export interface CustomerCartSnapshot {
  items: { name: string; quantity: number; unitPrice: number; lineTotal: number }[];
  subtotal: number;
  discount: number;
  total: number;
}

export type CustomerDisplayMessage =
  | { type: 'customer-display-ready' }
  | { type: 'customer-display-cart'; cart: CustomerCartSnapshot | null };

let displayWindow: Window | null = null;

export function openCustomerDisplay() {
  if (!displayWindow || displayWindow.closed) {
    displayWindow = window.open(posLocation('/customer-display'), '_blank', 'width=1024,height=768');
  } else {
    displayWindow.focus();
  }
}

function sendCart(cart: CustomerCartSnapshot | null) {
  if (!displayWindow || displayWindow.closed) return;
  const message: CustomerDisplayMessage = { type: 'customer-display-cart', cart };
  displayWindow.postMessage(message, window.location.origin);
}

function publishCurrentCart() {
  if (!displayWindow || displayWindow.closed) return;
  const state = useCartStore.getState();
  if (!state.items.length) { sendCart(null); return; }
  sendCart({
    items: state.items.map(item => {
      const unitPrice = Number(item.product.retailPrice) * (1 - item.discountRate / 100);
      return { name: item.product.name, quantity: item.quantity, unitPrice, lineTotal: unitPrice * item.quantity };
    }),
    subtotal: state.subtotal(),
    discount: state.orderDiscountAmount,
    total: state.total(),
  });
}

export function useCustomerDisplay() {
  useEffect(() => {
    function onReady(event: MessageEvent<CustomerDisplayMessage>) {
      if (event.origin === window.location.origin && event.source === displayWindow && event.data?.type === 'customer-display-ready') {
        publishCurrentCart();
      }
    }
    const clear = () => sendCart(null);
    const resume = (event: PageTransitionEvent) => { if (event.persisted) publishCurrentCart(); };
    window.addEventListener('message', onReady);
    window.addEventListener('pagehide', clear);
    window.addEventListener('pageshow', resume);
    const unsubscribe = useCartStore.subscribe((state, previous) => {
      if (state.items !== previous.items || state.orderDiscountAmount !== previous.orderDiscountAmount) publishCurrentCart();
    });
    publishCurrentCart();
    return () => {
      unsubscribe();
      window.removeEventListener('message', onReady);
      window.removeEventListener('pagehide', clear);
      window.removeEventListener('pageshow', resume);
      clear();
    };
  }, []);
}
