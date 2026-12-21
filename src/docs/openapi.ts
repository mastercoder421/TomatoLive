export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '0.3.0',
    description:
      'Order dispatch and live tracking backend. All errors use {"error":{"code","message","details"}}.',
  },
  servers: [{ url: '/', description: 'Current host' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
      queryToken: {
        type: 'apiKey',
        in: 'query',
        name: 'token',
        description: 'Alternative JWT transport for SSE /track EventSource clients.',
      },
    },
    schemas: {
      ErrorEnvelope: {
        type: 'object',
        required: ['error'],
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message', 'details'],
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              details: { type: 'object', additionalProperties: true },
            },
          },
        },
      },
      AuthResponse: {
        type: 'object',
        required: ['user', 'token'],
        properties: {
          user: {
            type: 'object',
            properties: {
              id: { type: 'string', format: 'uuid' },
              role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
              name: { type: 'string' },
              email: { type: 'string', format: 'email' },
            },
          },
          token: { type: 'string' },
        },
      },
      OrderItemInput: {
        type: 'object',
        description:
          'Lenient line item shape. Provide menu_item_id to look up authoritative menu price, or provide name + price. Quantity may be sent as "quantity" or "qty".',
        properties: {
          menu_item_id: { type: 'string', format: 'uuid' },
          name: { type: 'string' },
          price: { type: 'number', minimum: 0 },
          quantity: { type: 'integer', minimum: 1 },
          qty: { type: 'integer', minimum: 1 },
        },
      },
      CreateOrderRequest: {
        type: 'object',
        required: ['restaurant_id', 'items'],
        description:
          'Delivery location may be provided as top-level lat/lng OR nested delivery_location: { lat, lng }.',
        properties: {
          restaurant_id: { type: 'string', format: 'uuid' },
          items: {
            type: 'array',
            minItems: 1,
            items: { $ref: '#/components/schemas/OrderItemInput' },
          },
          lat: { type: 'number', minimum: -90, maximum: 90 },
          lng: { type: 'number', minimum: -180, maximum: 180 },
          delivery_location: {
            type: 'object',
            required: ['lat', 'lng'],
            properties: {
              lat: { type: 'number', minimum: -90, maximum: 90 },
              lng: { type: 'number', minimum: -180, maximum: 180 },
            },
          },
        },
      },
      OrderResponse: {
        type: 'object',
        required: ['id', 'status', 'total'],
        properties: {
          id: { type: 'string', format: 'uuid' },
          customer_id: { type: 'string', format: 'uuid' },
          restaurant_id: { type: 'string', format: 'uuid' },
          rider_id: { type: 'string', format: 'uuid', nullable: true },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          payment_status: { type: 'string', enum: ['PENDING', 'PAID', 'FAILED'] },
          total: { type: 'number', description: 'Exact NUMERIC(12,2) sum as a JSON number' },
          items: { type: 'array', items: { type: 'object' } },
          delivery_location: {
            type: 'object',
            properties: { lat: { type: 'number' }, lng: { type: 'number' } },
          },
          created_at: { type: 'string', format: 'date-time' },
          updated_at: { type: 'string', format: 'date-time' },
        },
      },
      PaymentWebhookPayload: {
        type: 'object',
        required: ['id', 'type', 'data'],
        properties: {
          id: { type: 'string' },
          type: { type: 'string', enum: ['payment.succeeded'] },
          data: {
            type: 'object',
            required: ['order_id', 'amount'],
            properties: {
              order_id: { type: 'string', format: 'uuid' },
              amount: { type: 'number', minimum: 0 },
            },
          },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        summary: 'Service health check',
        responses: {
          '200': { description: 'Healthy' },
          '503': { description: 'Database unreachable' },
        },
      },
    },
    '/api/auth/register': {
      post: {
        summary: 'Register a customer account',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'email', 'password'],
                properties: {
                  name: { type: 'string' },
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 8 },
                },
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'Customer registered',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/AuthResponse' } } },
          },
          '409': {
            description: 'Email already registered',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } },
          },
        },
      },
    },
    '/api/auth/login': {
      post: {
        summary: 'Authenticate and receive a JWT',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Authenticated',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/AuthResponse' } } },
          },
          '401': {
            description: 'Invalid credentials',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } },
          },
        },
      },
    },
    '/api/orders': {
      post: {
        summary: 'Create an order (idempotent)',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            in: 'header',
            name: 'Idempotency-Key',
            required: true,
            schema: { type: 'string' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/CreateOrderRequest' },
            },
          },
        },
        responses: {
          '201': {
            description: 'Order created (or replayed original order)',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderResponse' } } },
          },
          '422': {
            description: 'Idempotency key reused with a different request body',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } },
          },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        summary: 'Get order details',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          '200': {
            description: 'Order found',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderResponse' } } },
          },
          '403': { description: 'Forbidden' },
          '404': { description: 'Not found' },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        summary: 'Transition order status',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: {
                    type: 'string',
                    enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Updated or idempotent no-op',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderResponse' } } },
          },
          '409': {
            description: 'ILLEGAL_TRANSITION or PAYMENT_REQUIRED',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } },
          },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        summary: 'Server-Sent Events live tracking stream',
        security: [{ bearerAuth: [] }, { queryToken: [] }],
        parameters: [
          { in: 'path', name: 'id', required: true, schema: { type: 'string', format: 'uuid' } },
          { in: 'query', name: 'token', required: false, schema: { type: 'string' } },
          { in: 'header', name: 'Last-Event-ID', required: false, schema: { type: 'string' } },
        ],
        responses: {
          '200': {
            description: 'text/event-stream emitting snapshot, status_changed, rider_location, eta_updated',
          },
          '403': { description: 'Only owning customer or admin' },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        summary: 'Ingest rider GPS ping (buffered, flushed ~1s)',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number', minimum: -90, maximum: 90 },
                  lng: { type: 'number', minimum: -180, maximum: 180 },
                },
              },
            },
          },
        },
        responses: {
          '202': { description: 'Ping buffered' },
          '403': { description: 'Riders may only update their own location' },
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        summary: 'List active unexpired PENDING offers for a rider',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          '200': {
            description: 'Active offers',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    offers: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          offer_id: { type: 'string', format: 'uuid' },
                          order_id: { type: 'string', format: 'uuid' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        summary: 'Accept a dispatch offer (locked, guarded single tx)',
        security: [{ bearerAuth: [] }],
        parameters: [
          { in: 'path', name: 'id', required: true, schema: { type: 'string', format: 'uuid' } },
          { in: 'path', name: 'offerId', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          '200': { description: 'Offer accepted (or idempotent repeat)' },
          '403': { description: 'Offer belongs to a different rider' },
          '409': {
            description: 'OFFER_EXPIRED, ORDER_ALREADY_ASSIGNED, or RIDER_AT_CAPACITY',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } },
          },
        },
      },
    },
    '/api/support/ask': {
      post: {
        summary: 'Ask AI support grounded in order tools (falls back deterministically)',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['question'],
                properties: {
                  order_id: { type: 'string', format: 'uuid' },
                  question: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Grounded answer with fallback flag and tool data' },
          '403': { description: 'Customer requested an order they do not own' },
        },
      },
    },
    '/api/admin/delay-reasons': {
      get: {
        summary: 'Admin-only rule-based delay classifications with optional LLM explanation',
        security: [{ bearerAuth: [] }],
        responses: {
          '200': { description: 'Classified orders' },
          '403': { description: 'Admin role required' },
        },
      },
    },
    '/api/dev/mock-payment': {
      post: {
        summary: 'Dev-only signed mock payment trigger (mounted only when EVAL_MODE=true)',
        description:
          'Builds a payment.succeeded payload for the order total, signs it with WEBHOOK_SECRET, and invokes the exact same webhook verification service.',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['order_id'],
                properties: { order_id: { type: 'string', format: 'uuid' } },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Payment verified and processed via webhook service' },
          '403': { description: 'Only owning customer or admin' },
          '404': { description: 'Order not found or EVAL_MODE=false' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        summary: 'Signed payment webhook',
        parameters: [
          {
            in: 'header',
            name: 'X-Signature',
            required: true,
            schema: { type: 'string', example: 't=1700000000,v1=<hex hmac-sha256>' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/PaymentWebhookPayload' },
            },
          },
        },
        responses: {
          '200': { description: 'Processed or duplicate event' },
          '400': { description: 'Stale/invalid timestamp or validation error' },
          '401': { description: 'Missing or invalid signature' },
          '422': { description: 'Amount mismatch' },
        },
      },
    },
  },
};
