// The pilot school's size comes from the brief: Grade 8, sections 8A and 8B, 62 students and six
// subject teachers. The brief names only Meera, the coordinator, so every other name here is
// invented, as are the even split and who teaches which section.

export const PILOT_TEACHERS: { name: string; subject: string; classes: ('8A' | '8B')[] }[] = [
  { name: 'Anita Rao', subject: 'Maths', classes: ['8B'] },
  { name: 'Prakash Menon', subject: 'Maths', classes: ['8A'] },
  { name: 'Vikram Das', subject: 'Science', classes: ['8A'] },
  { name: 'Kavita Joshi', subject: 'Science', classes: ['8B'] },
  // The brief: two teachers share 8B for English and Hindi.
  { name: 'Farah Khan', subject: 'English', classes: ['8A', '8B'] },
  { name: 'Pooja Mishra', subject: 'Hindi', classes: ['8A', '8B'] },
];

export const PILOT_STUDENTS: Record<'8A' | '8B', string[]> = {
  '8A': [
    'Kabir Nair', 'Aditi Kulkarni', 'Akhil Goud', 'Ananya Iyer', 'Arjun Naidu', 'Ayaan Siddiqui', 'Bhavya Chowdary',
    'Charan Yadav', 'Deepika Rao', 'Farhan Shaikh', 'Gayatri Menon', 'Harsh Vardhan Singh', 'Imran Baig', 'Ishita Gupta',
    'Joel Thomas', 'Keerthana Varma', 'Lasya Reddy', 'Manoj Pillai', 'Mehwish Ahmed', 'Nikhil Sharma', 'Pranavi Raju',
    'Rehan Qureshi', 'Riya Patel', 'Sai Teja Kumar', 'Sana Fathima', 'Sharanya Das', 'Sneha Mehta', 'Tanvi Joshi',
    'Varun Chary', 'Yash Agarwal', 'Zoya Khan',
  ],
  '8B': [
    'Aarav Sharma', 'Diya Reddy', 'Abhinav Rao', 'Aisha Begum', 'Akshara Naidu', 'Anirudh Verma', 'Ayesha Siddiqua',
    'Bhargavi Goud', 'Chaitanya Chowdary', 'Daniel Joseph', 'Eshaan Malhotra', 'Faizan Ahmed', 'Harika Reddy',
    'Harpreet Kaur', 'Ishaan Nair', 'Kavya Pillai', 'Lakshmi Prasanna', 'Meghana Varma', 'Mohammed Rayyan',
    'Navya Iyer', 'Omkar Kulkarni', 'Prachi Jain', 'Rahul Yadav', 'Sahithi Raju', 'Samuel D’Souza', 'Shreya Banerjee',
    'Siddharth Menon', 'Sravani Kumari', 'Tejas Patil', 'Uzma Fatima', 'Vivek Chandra',
  ],
};
