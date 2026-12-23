// Orders & NIP-17 Encrypted Private Chat view:
// Supports full Freeman Market state machine for pickup, shipping, digital goods,
// post-accept encrypted shipping address + local erase, payment requests, disputes, and buyer notes.
import { el, clear, showToast, copyText } from '../dom.js';
import { t } from '../../i18n/en.js';
import { priceText } from '../price.js';
import { ORDER_STATES } from '../../domain/order.js';

export function renderOrdersView(container, app, selectedOrderId = null) {
  let destroyed = false;
  const cleanup = () => { destroyed = true; unsub(); };

  function renderOrderDetail(order) {
    const active = app.identity.getActiveRecord();
    const isSeller = Boolean(active && active.pubkey === order.sellerPubkey);

    const card = el('section', { class: 'panel stack', dataset: { testid: 'order-detail' } },
      el('div', { class: 'row between' },
        el('div', {},
          el('h1', {}, order.listingTitle),
          el('p', { class: 'small muted' }, `${priceText(order.amountStr, order.currency)} · ${t(`sell.${order.delivery}`)}${order.quantity > 1 ? ` · ${order.quantity}` : ''}`)
        ),
        el('span', { class: order.state === ORDER_STATES.PAID || order.state === ORDER_STATES.COMPLETED ? 'pill ok' : 'pill', dataset: { testid: 'order-state-pill' } }, order.state)
      ),
      el('p', { class: 'note' }, t('orders.nip17Notice')),
      el('p', { class: 'small muted' }, `${t('common.honestWarning')}`)
    );

    // Shipping address card (visible only after accept, erasable locally!)
    if (order.shippingAddress) {
      card.appendChild(el('div', { class: 'note warn stack', dataset: { testid: 'shipping-address-box' } },
        el('strong', {}, 'Encrypted shipping address (private to this order):'),
        el('div', {}, order.shippingAddress),
        el('button', {
          type: 'button',
          class: 'small danger',
          dataset: { testid: 'erase-address-btn' },
          onClick: async () => {
            await app.eraseOrderAddressLocally(order.id);
            showToast(t('orders.addressErased'));
          },
        }, t('orders.eraseAddress'))
      ));
    } else if (order.addressErased) {
      card.appendChild(el('p', { class: 'small muted' }, t('orders.addressErased')));
    }

    if (order.tracking) {
      card.appendChild(el('p', { class: 'note' }, `Seller tracking reference (claim): ${order.carrier ? `${order.carrier} — ` : ''}${order.tracking}`));
    }

    // Role & state-specific controls
    const actions = el('div', { class: 'stack', dataset: { testid: 'order-actions' } });

    if (order.state === ORDER_STATES.REQUESTED) {
      if (isSeller) {
        actions.appendChild(el('button', {
          type: 'button', class: 'primary big', dataset: { testid: 'accept-order-btn' },
          onClick: async () => {
            try { await app.sendOrderAction(order.id, 'accept'); }
            catch (err) { showToast(err.message, true); }
          },
        }, t('orders.accept')));
      }
      actions.appendChild(el('button', {
        type: 'button', class: 'danger',
        onClick: () => app.sendOrderAction(order.id, 'cancel'),
      }, t('orders.cancel')));
    }

    if (order.state === ORDER_STATES.ACCEPTED) {
      if (!isSeller && order.delivery === 'pickup' && !order.inspected) {
        actions.appendChild(el('div', { class: 'actions' },
          el('button', {
            type: 'button', class: 'primary', dataset: { testid: 'inspect-ok-btn' },
            onClick: () => app.sendOrderAction(order.id, 'inspect_ok'),
          }, t('orders.inspectOk')),
          el('button', {
            type: 'button', class: 'danger', dataset: { testid: 'decline-inspect-btn' },
            onClick: () => app.sendOrderAction(order.id, 'decline_inspection'),
          }, t('orders.declineInspect'))
        ));
      }
      if (!isSeller && order.delivery === 'shipping' && !order.shippingAddress) {
        const addrIn = el('textarea', { placeholder: 'Name, street, city, postal code (sent end-to-end encrypted only after seller accepted)', maxlength: '400', dataset: { testid: 'shipping-address-input' } });
        actions.appendChild(el('div', { class: 'stack' },
          el('label', {}, 'Shipping address', addrIn),
          el('button', {
            type: 'button', class: 'primary', dataset: { testid: 'send-address-btn' },
            onClick: async () => {
              if (!addrIn.value.trim()) { showToast('Enter a delivery address.', true); return; }
              await app.sendOrderAction(order.id, 'send_address', { address: addrIn.value });
              showToast('Encrypted shipping address sent.');
            },
          }, t('orders.sendAddress'))
        ));
      }
      if (isSeller) {
        const readyToQuote = (order.delivery === 'pickup' && (order.inspected || order.inPerson))
          || (order.delivery === 'shipping' && Boolean(order.shippingAddress))
          || order.delivery === 'digital';
        if (readyToQuote) {
          actions.appendChild(el('button', {
            type: 'button', class: 'primary big', dataset: { testid: 'request-payment-btn' },
            onClick: async () => {
              try {
                const listing = app.listings.get(order.listingCoord);
                if (!listing) throw new Error('That item is no longer on this phone.');
                await app.createSellerInvoiceForOrder(order, { ...(await app.resolveAmounts(listing, order.quantity)), media: listing.accepts });
                showToast('Fresh payment request sent privately.');
              } catch (err) {
                showToast(err?.message || 'Could not create payment request', true);
              }
            },
          }, t('orders.requestPayment')));
        } else {
          actions.appendChild(el('p', { class: 'small muted' },
            order.delivery === 'shipping'
              ? 'Waiting for buyer to send encrypted shipping address.'
              : 'Waiting for buyer to confirm inspection before requesting payment.'));
        }
      }
      actions.appendChild(el('div', { class: 'actions' },
        el('button', { type: 'button', class: 'danger', onClick: () => app.sendOrderAction(order.id, 'cancel') }, t('orders.cancel')),
        el('button', { type: 'button', onClick: () => app.sendOrderAction(order.id, 'dispute', { text: 'Paused for review' }) }, t('orders.dispute'))
      ));
    }

    if (order.state === ORDER_STATES.PAYMENT_REQUESTED && order.paymentRequest) {
      const req = order.paymentRequest;
      const payList = el('div', { class: 'stack' });
      for (const p of req.payments) {
        const uri = p.medium === 'lightning' ? `lightning:${p.value}`
          : p.medium === 'bitcoin' ? `bitcoin:${p.value}`
          : `monero:${p.value}`;
        payList.appendChild(el('div', { class: 'note stack' },
          el('strong', {}, `${p.medium.toUpperCase()} payment destination`),
          el('div', { class: 'mono small' }, p.value),
          el('div', { class: 'actions' },
            !isSeller ? el('a', { class: 'btn primary small', href: uri }, t('buy.pay', { amount: '' }).trim()) : null,
            el('button', { type: 'button', class: 'small', onClick: () => copyText(p.value) }, t('common.copy'))
          )
        ));
      }
      actions.appendChild(payList);

      if (!isSeller) {
        actions.appendChild(el('button', {
          type: 'button', dataset: { testid: 'buyer-sent-btn' },
          onClick: () => app.sendOrderAction(order.id, 'buyer_sent', { text: 'Payment sent from my wallet.' }),
        }, order.buyerClaimedPaid ? 'Buyer reported sending (waiting for seller wallet)' : 'I sent it'));
      } else {
        if (order.buyerClaimedPaid) {
          actions.appendChild(el('p', { class: 'note warn' }, 'Buyer reports sending—this is a claim only. Verify in your wallet before handing over.'));
        }
        actions.appendChild(el('div', { class: 'actions' },
          el('button', {
            type: 'button', class: 'primary', dataset: { testid: 'check-wallet-btn' },
            onClick: async () => {
              const res = await app.recheckOrderPayment(order.id);
              showToast(res ? `Wallet status: ${res.status}` : 'Checked wallet.');
            },
          }, 'Recheck wallet'),
          el('button', {
            type: 'button', dataset: { testid: 'seller-manual-paid-btn' },
            onClick: () => app.markOrderPaidManually(order.id),
          }, t('orders.manualPaid'))
        ));
      }
      actions.appendChild(el('button', {
        type: 'button', class: 'small',
        onClick: () => app.sendOrderAction(order.id, 'dispute', { text: 'Paused during payment' }),
      }, t('orders.dispute')));
    }

    if (order.state === ORDER_STATES.PAID) {
      if (isSeller) {
        const trackIn = el('input', { type: 'text', placeholder: 'Tracking number (required for shipping)', maxlength: '160', dataset: { testid: 'tracking-input' } });
        actions.appendChild(el('div', { class: 'stack' },
          order.delivery === 'shipping' ? el('label', {}, 'Tracking reference', trackIn) : null,
          el('button', {
            type: 'button', class: 'primary big', dataset: { testid: 'handoff-btn' },
            onClick: async () => {
              try {
                await app.sendOrderAction(order.id, 'handoff', { tracking: trackIn.value });
                showToast('Marked handed over / shipped.');
              } catch (err) {
                showToast(err?.message || 'Add tracking reference for shipped orders.', true);
              }
            },
          }, t('orders.markHandoff'))
        ));
      } else {
        actions.appendChild(el('p', { class: 'note ok' }, 'Paid! Waiting for seller to hand over or ship.'));
      }
      actions.appendChild(el('button', {
        type: 'button', class: 'small',
        onClick: () => app.sendOrderAction(order.id, 'dispute', { text: 'Paused after payment' }),
      }, t('orders.dispute')));
    }

    if (order.state === ORDER_STATES.HANDED_OFF) {
      if (!isSeller) {
        actions.appendChild(el('div', { class: 'actions' },
          el('button', {
            type: 'button', class: 'primary big', dataset: { testid: 'confirm-received-btn' },
            onClick: () => app.sendOrderAction(order.id, 'confirm_received'),
          }, t('orders.confirmReceived')),
          el('button', {
            type: 'button', class: 'danger',
            onClick: () => app.sendOrderAction(order.id, 'dispute', { text: 'Issue with delivery' }),
          }, t('orders.dispute'))
        ));
      } else {
        actions.appendChild(el('p', { class: 'note' }, 'Waiting for buyer to confirm receipt.'));
      }
    }

    if (order.state === ORDER_STATES.DISPUTED) {
      actions.appendChild(el('p', { class: 'note warn' },
        'Order paused. Both buyer and seller must agree to resume or cancel. Freeman cannot move or refund coins.'));
      const dRow = el('div', { class: 'actions' });
      if (!isSeller && order.beforeDispute === ORDER_STATES.HANDED_OFF && !order.returnClaimed) {
        dRow.appendChild(el('button', { type: 'button', onClick: () => app.sendOrderAction(order.id, 'report_return') }, t('orders.reportReturn')));
      }
      if (isSeller && order.returnClaimed && !order.returnAcked) {
        dRow.appendChild(el('button', { type: 'button', onClick: () => app.sendOrderAction(order.id, 'ack_return') }, t('orders.ackReturn')));
      }
      if (isSeller && order.paidVerified && !order.refundClaimed) {
        dRow.appendChild(el('button', { type: 'button', onClick: () => app.sendOrderAction(order.id, 'report_refund') }, t('orders.reportRefund')));
      }
      if (!isSeller && order.refundClaimed && !order.refundAcked) {
        dRow.appendChild(el('button', { type: 'button', onClick: () => app.sendOrderAction(order.id, 'ack_refund') }, t('orders.ackRefund')));
      }
      dRow.append(
        el('button', { type: 'button', onClick: () => app.sendOrderAction(order.id, 'propose_resume') }, t('orders.proposeResume')),
        el('button', { type: 'button', class: 'danger', onClick: () => app.sendOrderAction(order.id, 'propose_cancel') }, t('orders.proposeCancel'))
      );
      actions.appendChild(dRow);
    }

    if (order.state === ORDER_STATES.COMPLETED && !isSeller && !order.reviewed) {
      const noteIn = el('textarea', { placeholder: 'Share a factual note about this sale (signed with your key)…', maxlength: '500', dataset: { testid: 'buyer-note-input' } });
      actions.appendChild(el('div', { class: 'stack' },
        el('label', {}, t('orders.leaveNote'), noteIn),
        el('button', {
          type: 'button', class: 'primary', dataset: { testid: 'submit-note-btn' },
          onClick: async () => {
            try {
              await app.submitBuyerNote(order, { positive: true, note: noteIn.value });
              showToast('Signed buyer note published.');
            } catch (err) { showToast(err.message, true); }
          },
        }, t('orders.leaveNote'))
      ));
    }

    card.appendChild(actions);

    // Encrypted Chat transcript
    const chatBox = el('div', { class: 'chat', dataset: { testid: 'order-chat' } });
    for (const msg of order.chat) {
      const mine = (isSeller && msg.from === 'seller') || (!isSeller && msg.from === 'buyer');
      chatBox.appendChild(el('div', { class: mine ? 'bubble mine' : 'bubble' }, msg.text));
    }
    card.appendChild(el('h2', {}, 'Encrypted chat'));
    card.appendChild(chatBox);

    if (order.state !== ORDER_STATES.CANCELLED && order.state !== ORDER_STATES.COMPLETED) {
      const msgIn = el('input', { type: 'text', placeholder: 'Write an encrypted message…', maxlength: '1000', dataset: { testid: 'chat-input' } });
      card.appendChild(el('form', {
        class: 'row',
        onSubmit: async (e) => {
          e.preventDefault();
          if (!msgIn.value.trim()) return;
          try {
            await app.sendOrderAction(order.id, 'chat', { text: msgIn.value });
            msgIn.value = '';
          } catch (err) { showToast(err.message, true); }
        },
      }, msgIn, el('button', { type: 'submit', class: 'primary', dataset: { testid: 'chat-send-btn' } }, t('orders.sendMsg'))));
    }

    return card;
  }

  function render() {
    if (destroyed) return;
    // A message arriving must not wipe what someone is typing.
    const typing = document.activeElement;
    const kept = container.contains(typing) && typing.dataset?.testid && 'value' in typing ? [typing.dataset.testid, typing.value] : null;
    draw();
    const box = kept && container.querySelector(`[data-testid="${kept[0]}"]`);
    if (box) { box.value = kept[1]; box.focus({ preventScroll: true }); }
  }

  function draw() {
    clear(container);

    if (selectedOrderId) {
      const order = app.orders.get(selectedOrderId);
      container.appendChild(el('p', {}, el('a', { href: '#/orders' }, `← ${t('orders.title')}`)));
      if (!order) {
        container.appendChild(el('div', { class: 'panel' }, el('p', {}, 'Order not found on this device.')));
        return;
      }
      container.appendChild(renderOrderDetail(order));
      return;
    }

    container.appendChild(el('h1', {}, t('orders.title')));
    const list = [...app.orders.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    const bought = Object.entries(app.purchases).filter(([, p]) => p.at);
    if (bought.length) {
      container.appendChild(el('section', { class: 'panel' }, el('h2', {}, t('orders.bought')),
        el('ul', { class: 'sales' }, ...bought.slice(0, 30).map(([, p]) => el('li', {},
          el('span', {}, p.title, el('span', { class: 'small muted' }, ` ${t('buy.from', { seller: p.seller || t('buy.someone') })}`)),
          el('span', { class: p.rehearsal ? 'pill warn' : 'pill ok' }, p.rehearsal ? t('practice.paid') : p.amount))))));
    }
    if (!list.length && bought.length) return;
    if (!list.length) {
      container.appendChild(el('div', { class: 'panel' }, el('p', { class: 'muted' }, t('orders.empty'))));
      return;
    }

    const wrap = el('div', { class: 'stack' });
    for (const o of list) {
      wrap.appendChild(el('a', { class: 'panel row between card-link', href: `#/order/${o.id}` },
        el('div', {},
          el('strong', {}, o.listingTitle),
          el('div', { class: 'small muted' }, `${priceText(o.amountStr, o.currency)} · ${t(`sell.${o.delivery}`)}`)
        ),
        el('span', { class: o.state === ORDER_STATES.PAID || o.state === ORDER_STATES.COMPLETED ? 'pill ok' : 'pill' }, o.state)
      ));
    }
    container.appendChild(wrap);
  }

  const unsub = app.subscribeChange((reason) => {
    if (destroyed) return;
    if (reason.startsWith('order:') || reason.startsWith('paid:') || reason === 'resume') render();
  });

  render();
  return cleanup;
}
