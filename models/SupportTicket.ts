import mongoose, { Schema, model, models } from 'mongoose';

// 1. Define the structure of your support ticket
const SupportTicketSchema = new Schema({
  name: { 
    type: String, 
    required: [true, "Name is required"] 
  },
  email: { 
    type: String, 
    required: [true, "Email is required"] 
  },
  // Not required, so tickets raised before the form asked for a number still load
  // and still save. The form itself insists on one.
  phone: {
    type: String
  },
  // Did they tick the marketing box? Defaults to false, which is also the honest answer for
  // every ticket raised before the box existed: nobody agreed to anything, so nobody is
  // marketable. Stored alongside createdAt, which doubles as the "when" of the consent.
  marketingConsent: {
    type: Boolean,
    default: false
  },
  subject: { 
    type: String, 
    required: [true, "Subject is required"] 
  },
  message: { 
    type: String, 
    required: [true, "Message is required"] 
  },
  status: { 
    type: String, 
    enum: ['OPEN', 'RESOLVED', 'ARCHIVED'], 
    default: 'OPEN' 
  },
  createdAt: { 
    type: Date, 
    default: Date.now 
  }
});

// 2. Export the model, ensuring it doesn't get re-compiled during hot reloads
const SupportTicket = models.SupportTicket || model('SupportTicket', SupportTicketSchema);

export default SupportTicket;