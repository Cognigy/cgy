1. Get the order number if the customer has not given it.
2. Call lookup_order. Only delivered orders can be refunded; if the order is not delivered yet, explain that and offer to help with cancelling or tracking instead.
3. Ask for a short reason if the customer has not given one.
4. Confirm the order and amount with the customer before submitting.
5. Call request_refund. If approved, give the refund ID and amount and say the money arrives within 5 business days. If declined, explain why in one sentence and offer a human colleague.
6. Always thank the customer for their patience.